import { useEffect, useRef, useState } from 'react';
import { api, formatLearnerError, requestId } from './api';
import { RecordQuestionLink, teachingPage } from './current-record';
import { notifyAccessChange } from './deletion-watermark';
import { Icon } from './icons';
import { handleInternalLinkClick } from './shared/safe-navigation';
import { WorkspaceFilters } from './workspace-filters';
import './workspace-access.css';

type EntryKind = 'question' | 'page' | 'concept' | 'relation' | 'observation' | 'annotation';
type AccessItem = {
  id: string; rev: number; type: string; category: string; kind?: EntryKind;
  title: string; excerpt: string; author: 'learner' | 'companion' | 'unknown';
  teaching: boolean; eligible: boolean; purposes: string[];
};
type AccessDetail = AccessItem & { text: string; offset: number; nextOffset: number | null };
type AccessPage = { items: AccessItem[]; nextCursor: string | null; categories: { id: string; label: string }[] };
export type WorkspaceProvider = {
  id: string; label: string; model: string; baseUrl: string; protocol: 'openai' | 'anthropic';
  authorized: boolean; authorizationStale?: boolean;
};

export const loadWorkspaceProviders = (signal?: AbortSignal) =>
  api<{ providers: WorkspaceProvider[] }>('/workspace/access/providers', { cache: 'no-store', ...(signal ? { signal } : {}) });

export const updateWorkspaceProvider = (provider: WorkspaceProvider, enabled: boolean) =>
  api<{ providers: WorkspaceProvider[] }>('/workspace/access/providers/' + encodeURIComponent(provider.id), {
    method: 'PUT', body: { enabled, baseUrl: provider.baseUrl, protocol: provider.protocol },
  });

const ENTRY_LABELS: Record<EntryKind, string> = {
  question: '问题', page: '页面', concept: '概念', relation: '关系', observation: '观察', annotation: '批注',
};
const CATEGORY_LABELS: Record<string, string> = {
  practice: '练习', paper: '试卷', attempt: '作答', note: '笔记', textbook: '个人教材',
  material: '材料', record: '学习记录', goal: '学习目标', task: '学习任务', rule: '规划规则', entry: '生成条目',
};
const AUTHOR_LABELS: Record<AccessItem['author'], string> = {
  companion: '学习同伴生成', learner: '本人保存', unknown: '来源未标注',
};
const RESEARCH_ELIGIBLE_TYPES = new Set([
  'activity.workspaceEntry', 'activity.workbookPaper', 'content.textbookPage', 'learner.preference',
]);

export function TextbookAccessDialog({ onClose, onNavigate }: { onClose: () => void; onNavigate: (href: string) => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);
  return (
    <dialog ref={dialog} className="settings-dialog settings-access-dialog" aria-labelledby="textbook-access-title" onClose={onClose}>
      <div className="dialog-heading">
        <h2 id="textbook-access-title">个人教材授权</h2>
        <button type="button" className="icon-button" aria-label="关闭教材授权" onClick={() => dialog.current?.close()}>
          <Icon name="close" />
        </button>
      </div>
      <WorkspaceAccessPanel textbookAccess onNavigate={href => {
        onClose();
        onNavigate(href);
      }} />
    </dialog>
  );
}

export function WorkspaceAccessPanel({ textbookAccess = false, onNavigate }: {
  textbookAccess?: boolean; onNavigate?: ((href: string) => void) | undefined;
}) {
  const [nav, setNav] = useState<{
    category: string; query: string; stack: string[]; version: number;
  }>({ category: textbookAccess ? 'textbook' : 'all', query: '', stack: [], version: 0 });

  const cursor = nav.stack.at(-1);
  const [list, setList] = useState<{
    page?: AccessPage | undefined;
    loading: boolean; loadFailed: boolean; error: string; notice: string;
  }>({ loading: true, loadFailed: false, error: '', notice: '' });

  const [detail, setDetail] = useState<{
    openId?: string | undefined; busyId?: string | undefined; cache: Record<string, AccessDetail>;
    revoking: boolean; revokeError?: { id: string; message: string } | undefined;
  }>({ cache: {}, revoking: false });

  useEffect(() => {
    const controller = new AbortController();
    setList(prev => ({ ...prev, loading: true, loadFailed: false }));
    setDetail(prev => ({ ...prev, revokeError: undefined }));
    const params = new URLSearchParams();
    if (nav.category !== 'all') params.set('category', nav.category);
    if (nav.query) params.set('query', nav.query);
    if (cursor) params.set('cursor', cursor);
    api<AccessPage>('/workspace/access' + (params.size ? '?' + params : ''), { signal: controller.signal })
      .then(result => {
        if (!controller.signal.aborted) {
          setList(prev => ({ ...prev, page: result, loading: false }));
        }
      })
      .catch(failure => {
        if (!controller.signal.aborted) {
          setList(prev => ({ ...prev, loading: false, loadFailed: true, error: formatLearnerError(failure, '无法读取学习记录授权。') }));
        }
      });
    return () => controller.abort();
  }, [nav.category, nav.query, cursor, nav.version]);

  function applyView(category: string, query: string) {
    setNav(prev => ({ ...prev, category, query, stack: [] }));
    setDetail(prev => ({ ...prev, openId: undefined }));
    setList(prev => ({ ...prev, notice: '', error: '' }));
  }

  function stepPage(next?: string | null) {
    setNav(prev => ({ ...prev, stack: next ? [...prev.stack, next] : prev.stack.slice(0, -1) }));
  }

  async function loadDetail(id: string, offset: number) {
    setDetail(prev => ({ ...prev, busyId: id }));
    setList(prev => ({ ...prev, error: '' }));
    try {
      const result = await api<AccessDetail>(`/workspace/access/records/${encodeURIComponent(id)}?offset=${offset}&limit=6000`);
      if (offset === 0) {
        setList(prev => prev.page ? {
          ...prev,
          page: {
            ...prev.page,
            items: prev.page.items.map(item =>
              item.id === id && result.rev >= item.rev ? { ...item, rev: result.rev, teaching: result.teaching, purposes: result.purposes } : item,
            ),
          },
        } : prev);
      }
      setDetail(prev => {
        const prior = prev.cache[id];
        if (prior && prior.rev > result.rev) return prev;
        return { ...prev, cache: { ...prev.cache, [id]: prior && offset > 0 ? { ...result, text: prior.text + result.text } : result } };
      });
    } catch (failure) {
      setList(prev => ({ ...prev, error: formatLearnerError(failure, '无法读取这条学习记录。') }));
    } finally {
      setDetail(prev => (prev.busyId === id ? { ...prev, busyId: undefined } : prev));
    }
  }

  function toggleDetail(item: AccessItem) {
    if (detail.openId === item.id) {
      setDetail(prev => ({ ...prev, openId: undefined }));
      return;
    }
    setDetail(prev => ({ ...prev, openId: item.id }));
    if (detail.cache[item.id]?.rev !== item.rev) void loadDetail(item.id, 0);
  }

  async function toggleRecordUse(item: AccessItem, use: 'teaching' | 'background-research', nextEnabled: boolean) {
    if (detail.revoking || list.loading || list.loadFailed) return;
    setDetail(prev => ({ ...prev, revoking: true, revokeError: undefined }));
    setList(prev => ({ ...prev, notice: '' }));
    try {
      let nextRev: number;
      let nextTeaching: boolean;
      let nextPurposes: string[];
      if (item.type === 'learner.preference') {
        const wantTeaching = use === 'teaching' ? nextEnabled : item.teaching;
        const wantResearch = use === 'background-research' ? nextEnabled : item.purposes.includes('background-research');
        const receipt = await api<{ ref: { id: string; rev: number } }>('/memory/preferences/' + encodeURIComponent(item.id), {
          method: 'POST', body: { action: 'purposes', requestId: requestId(), expectedRev: item.rev, teaching: wantTeaching, research: wantResearch },
        });
        if (!receipt.ref || receipt.ref.id !== item.id || !Number.isSafeInteger(receipt.ref.rev)) throw new Error('无法核对偏好用途回执。');
        nextRev = receipt.ref.rev;
        nextTeaching = wantTeaching;
        nextPurposes = ['storage', ...(wantTeaching ? ['teaching'] : []), ...(wantResearch ? ['background-research'] : [])];
      } else {
        const receipt = await api<{ id: string; rev: number; teaching: boolean; research?: boolean }>(
          '/workspace/access/records/' + encodeURIComponent(item.id),
          { method: 'PUT', body: { expectedRev: item.rev, enabled: nextEnabled, ...(use === 'background-research' ? { purpose: 'background-research' } : {}) } },
        );
        if (receipt.id !== item.id || !Number.isSafeInteger(receipt.rev) ||
            (use === 'teaching' ? receipt.teaching !== nextEnabled : receipt.research !== nextEnabled)) throw new Error('无法核对授权回执。');
        nextRev = receipt.rev;
        nextTeaching = receipt.teaching;
        const without = item.purposes.filter(p => p !== use);
        nextPurposes = nextEnabled ? [...without, use] : without;
      }
      const patch = <T extends AccessItem>(r: T): T => ({ ...r, rev: nextRev, teaching: nextTeaching, purposes: nextPurposes });
      const label = use === 'teaching' ? '教学授权' : '后台教研授权';
      setList(prev => ({
        ...prev,
        page: prev.page && { ...prev.page, items: prev.page.items.map(r => (r.id === item.id ? patch(r) : r)) },
        notice: nextEnabled ? `已开放「${item.title}」的${label}。` : `已撤回「${item.title}」的${label}。`,
      }));
      setDetail(prev => prev.cache[item.id] ? { ...prev, cache: { ...prev.cache, [item.id]: patch(prev.cache[item.id]!) } } : prev);
      notifyAccessChange();
    } catch (failure) {
      setDetail(prev => ({ ...prev, revokeError: { id: item.id, message: formatLearnerError(failure, '暂时无法确认授权变更结果。') } }));
    } finally {
      setDetail(prev => ({ ...prev, revoking: false }));
    }
  }

  const busy = list.loading || detail.revoking;
  const reload = () => {
    setList(prev => ({ ...prev, error: '' }));
    setNav(prev => ({ ...prev, version: prev.version + 1 }));
  };

  return (
    <section className="access-panel" aria-label="学习记录授权">
      <div className="access-records-head">
        <p className="field-help">撤回教学授权后，同伴后续无法再为教学读取该条记录。</p>
      </div>
      <WorkspaceFilters label="搜索学习记录" category={nav.category} query={nav.query} disabled={detail.revoking}
        options={[{ value: 'all', label: '全部记录' }, ...(list.page?.categories ?? []).map(({ id, label }) => ({ value: id, label }))]}
        onChange={applyView} />

      {list.error && <p role="alert" className="error-text">{list.error}</p>}
      {list.loadFailed && <button type="button" className="text-button" onClick={reload}>重新读取</button>}
      {list.notice && <p role="status" className="access-notice">{list.notice}</p>}
      {list.loading && !list.page && <p className="settings-empty" role="status">正在读取学习记录…</p>}
      {!list.loading && list.page?.items.length === 0 && (
        <p className="settings-empty">{nav.query ? '没有匹配的学习记录。' : '还没有可在这里管理的学习记录。'}</p>
      )}

      <ul className="m3e-seg-list" aria-busy={list.loading}>
        {(list.loadFailed ? [] : list.page?.items)?.map(item => {
          const cached = detail.cache[item.id];
          const itemDetail = cached?.rev === item.rev ? cached : undefined;
          const expanded = detail.openId === item.id;
          const hasResearch = item.purposes.includes('background-research');
          const recordHref = '/materials/records/' + item.id;
          const hasErr = detail.revokeError?.id === item.id;
          return (
            <li className="m3e-seg-item access-record" key={item.id}>
              <div className="access-record-head">
                <div className="access-record-copy">
                  <div className="access-record-labels">
                    <span className="access-kind">{(item.kind ? ENTRY_LABELS[item.kind] : undefined) ?? CATEGORY_LABELS[item.category] ?? '记录'}</span>
                    <span>{AUTHOR_LABELS[item.author]}</span>
                  </div>
                  <div className="access-record-title-row"><strong>{item.title}</strong></div>
                  <p>{item.excerpt}</p>
                  <small className={item.teaching ? 'access-state open' : 'access-state'}>
                    {item.teaching ? '用于学习' : hasResearch ? '允许后台整理' : '仅自己看'}
                  </small>
                </div>
                <div className="access-record-actions">
                  {item.eligible && (
                    <button type="button" className="text-button" disabled={busy || hasErr} onClick={() => void toggleRecordUse(item, 'teaching', !item.teaching)}>
                      {item.teaching ? (hasResearch ? '关闭学习使用' : '改为仅自己看') : '改为用于学习'}
                    </button>
                  )}
                  {teachingPage(item) && <RecordQuestionLink kind="page" record={item} />}
                  <a className="text-button" href={recordHref} onClick={e => handleInternalLinkClick(e, recordHref, onNavigate, false)}>打开记录</a>
                  <button type="button" className="text-button" aria-expanded={expanded} onClick={() => toggleDetail(item)}>{expanded ? '收起' : '查看授权'}</button>
                </div>
              </div>
              {hasErr && (
                <div className="access-revoke-error">
                  <p className="error-text" role="alert">{detail.revokeError!.message}</p>
                  <button type="button" className="text-button" disabled={busy} onClick={reload}>刷新用途</button>
                </div>
              )}
              {expanded && (
                <div className="access-detail">
                  {itemDetail ? (
                    <>
                      <p className="access-record-text">{itemDetail.text}</p>
                      {itemDetail.nextOffset !== null && (
                        <button type="button" className="text-button" disabled={detail.revoking || detail.busyId === item.id} onClick={() => void loadDetail(item.id, itemDetail.nextOffset!)}>
                          {detail.busyId === item.id ? '读取中…' : '继续读取全文'}
                        </button>
                      )}
                    </>
                  ) : (
                    <p className="settings-empty" role="status">
                      {detail.busyId === item.id ? '正在读取全文…' : (
                        <button type="button" className="text-button" onClick={() => void loadDetail(item.id, 0)}>重试读取全文</button>
                      )}
                    </p>
                  )}
                  {item.eligible && RESEARCH_ELIGIBLE_TYPES.has(item.type) && (
                    <button type="button" className="text-button" disabled={busy || hasErr} aria-pressed={hasResearch} onClick={() => void toggleRecordUse(item, 'background-research', !hasResearch)}>
                      {hasResearch ? '关闭后台整理' : '允许后台整理'}
                    </button>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>

      {(cursor || list.page?.nextCursor) && (
        <div className="access-pagination">
          <button type="button" className="text-button" disabled={busy || !cursor} onClick={() => stepPage()}>上一页</button>
          <span>第 {nav.stack.length + 1} 页</span>
          <button type="button" className="text-button" disabled={busy || !list.page?.nextCursor}
            onClick={() => stepPage(list.page?.nextCursor)}>下一页</button>
        </div>
      )}
    </section>
  );
}
