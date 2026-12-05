import { RecordQuestionLink, teachingPage } from './current-record';
import { useEffect, useRef, useState } from 'react';
import { api, ApiError, requestId } from './api';
import { latestKey } from './deletion-watermark';
import { handleInternalLinkClick } from './shared/safe-navigation';
import { Icon } from './icons';
import { Disclosure } from './components/Disclosure';
import './workspace-access.css';

type EntryKind = 'question' | 'page' | 'concept' | 'relation' | 'observation' | 'annotation';

type AccessItem = {
  id: string;
  rev: number;
  type: string;
  category: string;
  kind?: EntryKind;
  title: string;
  excerpt: string;
  author: 'learner' | 'companion' | 'unknown';
  teaching: boolean;
  eligible: boolean;
  purposes: string[];
};

type AccessDetail = AccessItem & {
  text: string;
  offset: number;
  nextOffset: number | null;
};

type Provider = {
  id: string;
  label: string;
  model: string;
  baseUrl: string;
  protocol: 'openai' | 'anthropic';
  active: boolean;
  authorized: boolean;
  authorizationStale?: boolean;
};

type AccessPage = {
  items: AccessItem[];
  nextCursor: string | null;
  categories: { id: string; label: string }[];
  activeProviderId: string;
  providers: Provider[];
};

const entryLabels: Record<EntryKind, string> = {
  question: '问题',
  page: '页面',
  concept: '概念',
  relation: '关系',
  observation: '观察',
  annotation: '批注',
};

const categoryLabels: Record<string, string> = {
  practice: '练习',
  paper: '试卷',
  attempt: '作答',
  note: '笔记',
  textbook: '个人教材',
  material: '材料',
  record: '学习记录',
  entry: '生成条目',
};

function authorLabel(author: AccessItem['author']) {
  if (author === 'companion') return '学习同伴生成';
  if (author === 'learner') return '本人保存';
  return '来源未标注';
}

function failureMessage(failure: unknown, fallback: string) {
  return failure instanceof ApiError && failure.message && !failure.message.startsWith('HTTP ')
    ? failure.message
    : fallback;
}

export function TextbookAccessDialog({ onClose, onNavigate }: {
  onClose: () => void;
  onNavigate: (href: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);
  return (
    <dialog ref={dialog} className="settings-dialog settings-access-dialog"
      aria-labelledby="textbook-access-title" onClose={onClose}>
      <div className="dialog-heading">
        <h2 id="textbook-access-title">个人教材授权</h2>
        <button type="button" className="icon-button" aria-label="关闭教材授权"
          onClick={() => dialog.current?.close()}><Icon name="close" /></button>
      </div>
      <WorkspaceAccessPanel textbookAccess onNavigate={href => {
        onClose();
        onNavigate(href);
      }} />
    </dialog>
  );
}

export function WorkspaceAccessPanel({ textbookAccess = false, onNavigate }: {
  textbookAccess?: boolean;
  onNavigate?: ((href: string) => void) | undefined;
}) {
  const [page, setPage] = useState<AccessPage>();
  const [providers, setProviders] = useState<Provider[]>([]);
  const [categories, setCategories] = useState<{ id: string; label: string }[]>([]);
  const [view, setView] = useState<{ category: string; query: string; cursor: string | undefined }>({
    category: textbookAccess ? 'textbook' : 'all',
    query: '',
    cursor: undefined,
  });
  const [stack, setStack] = useState<(string | undefined)[]>([undefined]);
  const [search, setSearch] = useState('');
  const [version, setVersion] = useState(0);
  const [loading, setLoading] = useState(true);
  const [detailBusy, setDetailBusy] = useState<string>();
  const [openId, setOpenId] = useState<string>();
  const [details, setDetails] = useState<Record<string, AccessDetail>>({});
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [revoking, setRevoking] = useState(false);
  const [providerBusy, setProviderBusy] = useState<string>();
  const [revokeError, setRevokeError] = useState<{ id: string; message: string }>();
  const [loadFailed, setLoadFailed] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setLoadFailed(false);
    const params = new URLSearchParams();
    if (view.category !== 'all') params.set('category', view.category);
    if (view.query) params.set('query', view.query);
    if (view.cursor) params.set('cursor', view.cursor);
    api<AccessPage>('/workspace/access' + (params.size ? '?' + params.toString() : ''), {
      signal: controller.signal,
    }).then((result) => {
      if (controller.signal.aborted) return;
      setPage(result);
      setProviders(result.providers);
      setCategories(result.categories);
    }).catch((failure) => {
      if (controller.signal.aborted) return;
      setLoadFailed(true);
      setError(failureMessage(failure, '无法读取学习记录授权。'));
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [view, version]);

  function applyView(category: string, query: string) {
    setStack([undefined]);
    setView({ category, query, cursor: undefined });
    setOpenId(undefined);
    setNotice('');
    setError('');
  }

  function searchRecords() {
    applyView(view.category, search.trim());
  }

  function nextPage() {
    if (!page?.nextCursor || loading) return;
    setStack((current) => [...current, page.nextCursor!]);
    setView((current) => ({ ...current, cursor: page.nextCursor! }));
  }

  function previousPage() {
    if (loading || stack.length <= 1) return;
    const next = stack.slice(0, -1);
    setStack(next);
    setView((current) => ({ ...current, cursor: next.at(-1) }));
  }

  async function loadDetail(id: string, offset: number) {
    setDetailBusy(id);
    setError('');
    try {
      const result = await api<AccessDetail>(
        '/workspace/access/records/' + encodeURIComponent(id) +
        '?offset=' + String(offset) + '&limit=6000',
      );
      if (offset === 0) {
        setPage(current => current && { ...current, items: current.items.map(item =>
          item.id === id && result.rev >= item.rev ? { ...item, rev: result.rev, teaching: result.teaching, purposes: result.purposes } : item) });
        setRevokeError(current => current?.id === id ? undefined : current);
      }
      setDetails((current) => {
        const previous = current[id];
        if (previous && previous.rev > result.rev) return current;
        return {
          ...current,
          [id]: previous && offset > 0
            ? { ...result, text: previous.text + result.text }
            : result,
        };
      });
    } catch (failure) {
      setError(failureMessage(failure, '无法读取这条学习记录。'));
    } finally {
      setDetailBusy((current) => current === id ? undefined : current);
    }
  }

  function toggleDetail(item: AccessItem) {
    if (openId === item.id) {
      setOpenId(undefined);
      return;
    }
    setOpenId(item.id);
    if (details[item.id]?.rev !== item.rev) void loadDetail(item.id, 0);
  }

  const RESEARCH_ELIGIBLE_TYPES = new Set([
    'activity.workspaceEntry',
    'activity.workbookPaper',
    'content.textbookPage',
    'learner.preference',
  ]);

  async function toggleProvider(provider: Provider) {
    if (providerBusy || loading || loadFailed) return;
    setProviderBusy(provider.id);
    setError('');
    setNotice('');
    const nextEnabled = !provider.authorized;
    try {
      const result = await api<{ providers: Provider[] }>(
        '/workspace/access/providers/' + encodeURIComponent(provider.id),
        {
          method: 'PUT',
          body: {
            enabled: nextEnabled,
            baseUrl: provider.baseUrl,
            protocol: provider.protocol,
          },
        },
      );
      setProviders(result.providers);
      setNotice(nextEnabled ? `已授权模型「${provider.label}」访问学习记录。` : `已撤回模型「${provider.label}」的学习记录访问授权。`);
    } catch (failure) {
      setError(failureMessage(failure, '无法更新模型授权状态，请稍后再试。'));
    } finally {
      setProviderBusy(undefined);
    }
  }

  async function toggleRecordUse(item: AccessItem, use: 'teaching' | 'background-research', nextEnabled: boolean) {
    if (revoking || loading || loadFailed) return;
    setRevoking(true);
    setRevokeError(undefined);
    setNotice('');
    try {
      let nextRev: number;
      let nextTeaching: boolean;
      let nextPurposes: string[];
      if (item.type === 'learner.preference') {
        const wantTeaching = use === 'teaching' ? nextEnabled : item.teaching;
        const wantResearch = use === 'background-research' ? nextEnabled : item.purposes.includes('background-research');
        const receipt = await api<{ ref: { id: string; rev: number } }>(
          '/memory/preferences/' + encodeURIComponent(item.id),
          {
            method: 'POST',
            body: {
              action: 'purposes',
              requestId: requestId(),
              expectedRev: item.rev,
              teaching: wantTeaching,
              research: wantResearch,
            },
          },
        );
        if (!receipt.ref || receipt.ref.id !== item.id || !Number.isSafeInteger(receipt.ref.rev)) {
          throw new Error('无法核对偏好用途回执。');
        }
        nextRev = receipt.ref.rev;
        nextTeaching = wantTeaching;
        nextPurposes = ['storage', ...(wantTeaching ? ['teaching'] : []), ...(wantResearch ? ['background-research'] : [])];
      } else {
        const receipt = await api<{ id: string; rev: number; teaching: boolean; research?: boolean }>(
          '/workspace/access/records/' + encodeURIComponent(item.id),
          {
            method: 'PUT',
            body: {
              expectedRev: item.rev,
              enabled: nextEnabled,
              ...(use === 'background-research' ? { purpose: 'background-research' } : {}),
            },
          },
        );
        if (receipt.id !== item.id || !Number.isSafeInteger(receipt.rev)) {
          throw new Error('无法核对授权回执。');
        }
        nextRev = receipt.rev;
        nextTeaching = receipt.teaching;
        const without = item.purposes.filter(purpose => purpose !== use);
        nextPurposes = nextEnabled ? [...without, use] : without;
      }
      const patch = <T extends AccessItem>(record: T): T => ({
        ...record,
        rev: nextRev,
        teaching: nextTeaching,
        purposes: nextPurposes,
      });
      setPage(current => current && { ...current, items: current.items.map(record => record.id === item.id ? patch(record) : record) });
      setDetails(current => current[item.id] ? { ...current, [item.id]: patch(current[item.id]!) } : current);
      const label = use === 'teaching' ? '教学授权' : '后台教研授权';
      setNotice(nextEnabled ? `已开放「${item.title}」的${label}。` : `已撤回「${item.title}」的${label}。`);
      window.dispatchEvent(new Event(latestKey));
    } catch (failure) {
      setRevokeError({ id: item.id, message: failureMessage(failure, '暂时无法确认授权变更结果。') });
    } finally {
      setRevoking(false);
    }
  }

  const authorized = providers.filter(provider => provider.authorized);
  const categoryOptions = [{ id: 'all', label: '全部记录' }, ...categories];
  const busy = loading || revoking || Boolean(providerBusy);

  return (
    <section className="access-panel" aria-label="学习记录授权">
      <div className="access-records-head">
        <p className="field-help">撤回教学授权后，同伴后续无法再为教学读取该条记录。</p>
      </div>
      {!loadFailed && providers.length > 0 && (
        <Disclosure
          className="access-recipients"
          summary={<>
            <strong>模型访问状态</strong>
            <span className="access-recipients-count">{authorized.length} / {providers.length} 个已授权</span>
          </>}
        >
          <ul>
            {providers.map(provider => (
              <li key={provider.id}>
                <strong>{provider.label}</strong>
                <span>{provider.authorized ? '已授权' : provider.authorizationStale ? '模型配置已变更' : '未授权'}</span>
                <button
                  type="button"
                  className={provider.authorized ? 'text-button danger' : 'text-button'}
                  disabled={busy}
                  aria-pressed={provider.authorized}
                  onClick={() => void toggleProvider(provider)}
                >
                  {providerBusy === provider.id
                    ? '更新中…'
                    : provider.authorized
                      ? '撤回授权'
                      : '授权访问'}
                </button>
              </li>
            ))}
          </ul>
        </Disclosure>
      )}
      <div className="access-controls">
        <label className="access-search">
          <Icon name="search" />
          <input
            aria-label="搜索学习记录"
            value={search}
            maxLength={120}
            placeholder="搜索标题或正文"
            onChange={(event) => setSearch(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Enter') return;
              event.preventDefault();
              searchRecords();
            }}
          />
        </label>
        <button type="button" className="tonal-button" disabled={busy} onClick={searchRecords}>
          搜索
        </button>
        {view.query && (
          <button
            type="button"
            className="text-button"
            disabled={busy}
            onClick={() => {
              setSearch('');
              applyView(view.category, '');
            }}
          >
            清除搜索
          </button>
        )}
      </div>
      <label className="access-filter">
        <span>类型</span>
        <select value={view.category} disabled={busy} onChange={event => applyView(event.target.value, view.query)}>
          {categoryOptions.map(category => <option key={category.id} value={category.id}>{category.label}</option>)}
        </select>
      </label>

      {error && <p role="alert" className="error-text">{error}</p>}
      {loadFailed && <button type="button" className="text-button" onClick={() => {
        setError('');
        setVersion(current => current + 1);
      }}>重新读取</button>}
      {notice && <p role="status" className="access-notice">{notice}</p>}
      {loading && !page && <p className="settings-empty" role="status">正在读取学习记录…</p>}
      {!loading && page?.items.length === 0 && (
        <p className="settings-empty">
          {view.query ? '没有匹配的学习记录。' : '还没有可在这里管理的学习记录。'}
        </p>
      )}

      <ul className="m3e-seg-list" aria-busy={loading}>
        {(loadFailed ? [] : page?.items)?.map((item) => {
          const cached = details[item.id];
          const detail = cached?.rev === item.rev ? cached : undefined;
          const expanded = openId === item.id;
          return (
            <li className="m3e-seg-item access-record" key={item.id}>
              <div className="access-record-head">
                <div className="access-record-copy">
                  <div className="access-record-labels">
                    <span className="access-kind">
                      {item.kind ? entryLabels[item.kind] : categoryLabels[item.category] ?? '记录'}
                    </span>
                    <span>{authorLabel(item.author)}</span>
                  </div>
                  <div className="access-record-title-row">
                    <strong>{item.title}</strong>
                  </div>
                  <p>{item.excerpt}</p>
                  <small className={item.teaching ? 'access-state open' : 'access-state'}>
                    {item.teaching
                      ? '允许同伴用于教学'
                      : item.purposes.includes('background-research') ? '允许后台教研' : '未开放教学'}
                  </small>
                </div>
                <div className="access-record-actions">
                  {teachingPage(item) && <RecordQuestionLink kind="page" record={item} />}
                  <a className="text-button" href={'/materials/records/' + item.id}
                    onClick={event => handleInternalLinkClick(event, '/materials/records/' + item.id, onNavigate, false)}>打开记录</a>
                  <button type="button" className="text-button" aria-expanded={expanded} onClick={() => toggleDetail(item)}>
                    {expanded ? '收起' : '查看授权'}
                  </button>
                </div>
              </div>
              {expanded && (
                <div className="access-detail">
                  {detail ? (
                    <>
                      <p className="access-record-text">{detail.text}</p>
                      {detail.nextOffset !== null && (
                        <button
                          type="button"
                          className="text-button"
                          disabled={revoking || detailBusy === item.id}
                          onClick={() => void loadDetail(item.id, detail.nextOffset!)}
                        >
                          {detailBusy === item.id ? '读取中…' : '继续读取全文'}
                        </button>
                      )}
                    </>
                  ) : (
                    <p className="settings-empty" role="status">
                      {detailBusy === item.id ? '正在读取全文…' : (
                        <button type="button" className="text-button" onClick={() => void loadDetail(item.id, 0)}>重试读取全文</button>
                      )}
                    </p>
                  )}
                  {revokeError?.id === item.id && (
                    <div className="access-revoke-error">
                      <p className="error-text" role="alert">{revokeError.message}</p>
                      <button type="button" className="text-button" disabled={detailBusy === item.id}
                        onClick={() => void loadDetail(item.id, 0)}>核对这条授权</button>
                    </div>
                  )}
                  {item.eligible && revokeError?.id !== item.id && (
                    <div className="access-record-toggles">
                      <button
                        type="button"
                        className={item.teaching ? 'text-button danger' : 'text-button'}
                        disabled={busy || detailBusy === item.id}
                        aria-pressed={item.teaching}
                        onClick={() => void toggleRecordUse(item, 'teaching', !item.teaching)}
                      >
                        {item.teaching ? '撤回教学授权' : '恢复教学授权'}
                      </button>
                      {RESEARCH_ELIGIBLE_TYPES.has(item.type) && (
                        <button
                          type="button"
                          className={item.purposes.includes('background-research') ? 'text-button danger' : 'text-button'}
                          disabled={busy || detailBusy === item.id}
                          aria-pressed={item.purposes.includes('background-research')}
                          onClick={() => void toggleRecordUse(item, 'background-research', !item.purposes.includes('background-research'))}
                        >
                          {item.purposes.includes('background-research') ? '关闭后台教研' : '允许后台教研'}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>

      {(stack.length > 1 || page?.nextCursor) && (
        <div className="access-pagination">
          <button
            type="button"
            className="text-button"
            disabled={busy || stack.length <= 1}
            onClick={previousPage}
          >
            上一页
          </button>
          <span>第 {stack.length} 页</span>
          <button
            type="button"
            className="text-button"
            disabled={busy || !page?.nextCursor}
            onClick={nextPage}
          >
            下一页
          </button>
        </div>
      )}
    </section>
  );
}
