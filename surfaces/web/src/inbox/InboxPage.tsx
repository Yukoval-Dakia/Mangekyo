import { useEffect, useState } from 'react';
import { api, ApiError, remember, remembered, submissionId } from '../api';
import { Disclosure } from '../components/Disclosure';
import { Icon } from '../icons';
import { isSafeInternalHref } from '../shared/safe-navigation';
import { safeParseJson } from '../shared/safe-values';
import { INBOX_REFRESH, inboxIcons, type InboxItem, type InboxSnapshot } from './inbox-model';
import './inbox.css';

function refreshInbox() {
  window.dispatchEvent(new Event(INBOX_REFRESH));
}

async function decide(item: InboxItem, choice: 'accept' | 'reject', requestId: string) {
  const action = item[choice];
  const path = action?.path.replace(/^\/api\//, '/');
  if (action?.method !== 'POST' || !path || !isSafeInternalHref(path)) throw new Error('事项操作已过期。');
  await api(path, { method: 'POST', body: { ...action.body, requestId } });
}

const pendingKey = 'inbox-pending-decision';
type Pending = { key: string; requestId: string; choice: 'accept' | 'reject'; expiresAt: number };

export function InboxPage({ inbox }: { inbox: InboxSnapshot }) {
  const [resolved, setResolved] = useState('');
  const [pending, setPending] = useState(() => safeParseJson<Pending>(remembered(pendingKey)) ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const current = inbox.items.find(item => item.key === pending?.key);
  const visible = inbox.items.filter(item => item.key !== resolved && item.key !== pending?.key);
  const updated = '这项建议已更新，请查看收件箱里的最新内容。';

  function stage(item: InboxItem, choice: Pending['choice']) {
    if (pending) return;
    setError('');
    const next = { key: item.key, requestId: submissionId(), choice, expiresAt: Date.now() + 4_000 };
    remember(pendingKey, JSON.stringify(next));
    setPending(next);
  }

  function clear() {
    remember(pendingKey, null);
    setPending(null);
  }

  useEffect(() => {
    if (!pending || inbox.loading || inbox.failed || busy) return;
    if (!current) {
      clear();
      setError(updated);
      return;
    }
    const timer = window.setTimeout(() => {
      if (remembered(pendingKey) !== JSON.stringify(pending)) {
        setPending(null);
        return;
      }
      setBusy(true);
      void decide(current, pending.choice, pending.requestId)
        .then(() => setResolved(current.key))
        .catch(failure => setError(failure instanceof ApiError && [404, 409, 410].includes(failure.status)
          ? updated : '这项决定暂未提交，请重试。'))
        .finally(() => {
          if (remembered(pendingKey) === JSON.stringify(pending)) clear();
          setBusy(false);
          refreshInbox();
        });
    }, Math.max(0, pending.expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [pending, current, inbox.loading, inbox.failed, busy]);

  return (
    <section className="inbox-page" aria-label="收件箱" aria-busy={inbox.loading || busy}>
      <header className="inbox-head">
        <div className="inbox-head-copy"><h1>收件箱</h1><p>仅显示需要你决定的事项</p></div>
      </header>
      {inbox.loading && <p role="status">正在读取收件箱…</p>}
      {inbox.failed && <div className="inbox-status" role="alert">
        <span>暂时读不到收件箱。</span>
        <button className="text-button" type="button" onClick={refreshInbox}>重新读取</button>
      </div>}
      {error && <p className="inbox-status" role="status">{error}</p>}
      {!inbox.loading && !inbox.failed && !visible.length && !pending && (
        <div className="inbox-empty" role="status">
          <strong>都处理好了</strong><p>需要你拿主意的事项才会出现在这里。</p>
        </div>
      )}
      {inbox.items.length > 0 && <ul className="inbox-list" aria-label="待你决定的事项">
        {inbox.items.map(item => {
          const isCollapsed = item.key === resolved || item.key === pending?.key;
          const disabled = Boolean(pending);
          return (
            <li key={item.key} className="inbox-item m3e-collapse" data-open={!isCollapsed} inert={isCollapsed}>
              <div className="m3e-collapse-inner">
                <div className="inbox-item-inner">
                  <span className="inbox-item-icon"><Icon name={inboxIcons[item.category]} /></span>
                  <div className="inbox-item-copy">
                    <strong>{item.title}</strong>
                    <p className="inbox-item-summary">{item.summary}</p>
                    {item.summary.length > 48 && <Disclosure variant="inline" summary="完整说明">
                      <p className="inbox-item-detail">{item.summary}</p>
                    </Disclosure>}
                  </div>
                  <div className="inbox-item-actions">
                    {item.accept ? <button className="tonal-button" type="button" disabled={disabled}
                      onClick={() => stage(item, 'accept')}>{item.category === 'merge_conflict' ? '归并' : '采纳'}</button>
                      : item.href && <a className="tonal-button" href={item.href}>去核对</a>}
                    {item.reject && <button className="text-button" type="button" disabled={disabled}
                      onClick={() => stage(item, 'reject')}>{item.category === 'merge_conflict' ? '保留两者' : '忽略'}</button>}
                  </div>
                </div>
              </div>
            </li>
          );
        })}
      </ul>}
      {pending && <div className="inbox-snackbar" role="status">
        <span>{busy ? '正在提交决定…' : pending.choice === 'accept' ? '即将采纳归并' : '即将保留两者'}</span>
        {!busy && <button className="inbox-snackbar-undo" type="button" onClick={clear}>撤销</button>}
      </div>}
    </section>
  );
}
