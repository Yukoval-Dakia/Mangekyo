import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import type { WorkbookFeedback } from '../../../modules/activity/workbook-values.ts';
import { api, ApiError, requestId } from './api';
import { ExpectedView } from './expected-view';
import { Icon } from './icons';
import { ReadState, useResource } from './workspace';

type Sheet = { id: string; title: string; steps: string[]; source: { href: string } };
type Source = { paperTitle: string; questionNumber: number; prompt: string; feedback: WorkbookFeedback };
type ResearchPreferences = { revision: number; enabled: boolean; jitPrep: boolean; pace: string; retentionDays: number };
const researchSettingsChanged = 'research-settings-changed';

export function Disclosure({ title, description, children, initiallyOpen = false }: {
  title: string; description?: string; children: ReactNode; initiallyOpen?: boolean;
}) {
  const [open, setOpen] = useState(initiallyOpen);
  const id = useId();
  return <section className="settings-disclosure">
    <button type="button" className="settings-disclosure-button" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
      <span><strong>{title}</strong>{description && <small>{description}</small>}</span><Icon name="chevron" />
    </button>
    <div id={id} className="m3e-collapse" data-open={open} inert={!open}>
      <div className="m3e-collapse-inner">{open && children}</div>
    </div>
  </section>;
}

export function ResearchSettings({ privacy = false }: { privacy?: boolean }) {
  const resource = useResource<ResearchPreferences>('/research/settings');
  const care = useResource<{ pause: { active: boolean; expiresAt: string | null } }>(privacy ? null : '/care/support');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const preferences = resource.data;
  async function save(update: Partial<ResearchPreferences>) {
    if (!preferences || busy) return;
    setBusy(true);
    setMessage('');
    try {
      resource.replace(await api<ResearchPreferences>('/research/settings', {
        method: 'PUT', body: { revision: preferences.revision, enabled: preferences.enabled, ...update, requestId: requestId() },
      }));
      window.dispatchEvent(new Event(researchSettingsChanged));
    } catch {
      setMessage('设置尚未保存，请核对当前状态后重试。');
      resource.reload();
    } finally { setBusy(false); }
  }
  async function togglePause() {
    setBusy(true);
    setMessage('');
    try {
      await api(care.data?.pause.active ? '/care/pause/resume' : '/care/pause', { method: 'POST', body: { requestId: requestId() } });
      care.reload();
    } catch { setMessage('未能确认安心暂停状态，请重试。'); }
    finally { setBusy(false); }
  }
  return <>
    <ReadState resource={resource} />
    {preferences && (privacy ? <Disclosure title="高级">
      <label className="field">后台分析资料保留期
        <select disabled={busy} value={preferences.retentionDays} onChange={event => void save({ retentionDays: Number(event.target.value) })}>
          <option value={7}>7 天</option><option value={30}>30 天（默认）</option><option value={90}>90 天</option><option value={0}>仅本次</option>
        </select>
      </label>
    </Disclosure> : <>
      <label className="settings-toggle">
        <span><strong>自动后台整理与备课</strong><small>空闲时根据目标、学习记录和已授权资料整理教材。前台学习始终自动让路。</small></span>
        <input type="checkbox" role="switch" checked={preferences.enabled} disabled={busy} onChange={event => void save({ enabled: event.target.checked })} />
      </label>
      <label className="settings-toggle">
        <span><strong>开课与做题前自动即时备课</strong><small>进入新题或新主题前，提前准备要点、错因提醒和参考素材，不必每次从零开始</small></span>
        <input type="checkbox" role="switch" checked={preferences.jitPrep} disabled={busy} onChange={event => void save({ jitPrep: event.target.checked })} />
      </label>
      <div className="research-controls">
        {care.data?.pause.active && <span role="status">安心暂停已开启{care.data.pause.expiresAt && `，至 ${new Date(care.data.pause.expiresAt).toLocaleString()}`}</span>}
        <button type="button" className="tonal-button" disabled={busy || !care.data} onClick={() => void togglePause()}>
          {care.data?.pause.active ? '恢复后台整理' : '安心暂停 24 小时'}
        </button>
      </div>
      <Disclosure title="高级">
        <label className="field">后台整理频率
          <select disabled={busy} value={preferences.pace} onChange={event => void save({ pace: event.target.value })}>
            <option value="gentle">轻柔</option><option value="standard">标准（推荐）</option><option value="active">积极</option>
          </select>
        </label>
      </Disclosure>
    </>)}
    {message && <p role="alert" className="error-text">{message}</p>}
  </>;
}

function WorksheetSource({ href, unavailable }: { href: string; unavailable: () => void }) {
  const [source, setSource] = useState<Source>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function open() {
    setBusy(true);
    setError('');
    try {
      setSource(await api<Source>(href.slice('/api'.length)));
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) unavailable();
      else setError('无法读取来源，请重试。');
    } finally { setBusy(false); }
  }
  return <>
    <button type="button" className="text-button" disabled={busy} aria-expanded={!!source}
      onClick={() => source ? setSource(undefined) : void open()}>{source ? '收起来源' : '查看原卷来源'}</button>
    {error && <p role="alert">{error}</p>}
    {source && <blockquote>
      <strong>{source.paperTitle} · 第 {source.questionNumber} 题</strong>
      <p>{source.prompt}</p><p>你的原答：{source.feedback.answer}</p>
      <p><ExpectedView expected={source.feedback.expected} /></p>
    </blockquote>}
  </>;
}

function WorksheetContents({ sheet }: { sheet: Sheet }) {
  return <>
    <h3>{sheet.title}</h3>
    <p className="field-help">根据你这次的真实作答整理，先回看最影响下一步的地方。</p>
    <ol>{sheet.steps.map((step, i) => <li key={i}>{step}</li>)}</ol>
  </>;
}

type WorksheetFailure = 'model_unavailable';
const modelUnavailable = '当前没有可用的教研模型，未生成复习单。';

function Worksheet({ path, refresh }: { path: string; refresh: () => void }) {
  const resource = useResource<{ worksheet: Sheet | null; failure?: WorksheetFailure }>(path);
  const sheet = resource.data?.worksheet;
  return <div className="research-sheet">
    <ReadState resource={resource} />
    {!resource.error && resource.data && (sheet ? <>
      <WorksheetContents sheet={sheet} />
      <WorksheetSource key={sheet.id} href={sheet.source.href} unavailable={refresh} />
    </> : <p>{resource.data.failure === 'model_unavailable' ? modelUnavailable : '暂未产出复习单。'} <button type="button" className="text-button" onClick={refresh}>重新查看</button></p>)}
  </div>;
}

export function AttemptResearch({ paperId, attemptId }: { paperId: string; attemptId: string; onSaved?: () => void }) {
  const path = '/papers/' + encodeURIComponent(paperId) + '/attempts/' + encodeURIComponent(attemptId) + '/research';
  return <AttemptResearchView path={path} />;
}

function AttemptResearchView({ path }: { path: string }) {
  const resource = useResource<{ allowed: boolean; enabled: boolean; worksheet: Sheet | null; failure?: WorksheetFailure }>(path);
  const view = resource.data;
  if (!view) return <ReadState resource={resource} />;
  return (
    <section className="research-choice" aria-label="本次作答教研摘要">
      {!view.enabled && <p className="field-help">后台教研当前处于关闭状态，可在「学习设置」中启用。</p>}
      <div className="research-sheet">
        {view.worksheet ? <>
          <WorksheetContents sheet={view.worksheet} />
          <WorksheetSource key={view.worksheet.id} href={view.worksheet.source.href} unavailable={resource.reload} />
        </> : <p>{view.failure === 'model_unavailable' ? modelUnavailable : '暂未产出复习单。'} <button type="button" className="text-button" onClick={resource.reload}>重新查看</button></p>}
      </div>
    </section>
  );
}

type ReconciliationResearchView = {
  enabled: boolean;
  revision: number;
  allowed: boolean;
  failure?: WorksheetFailure;
  worksheet: (Sheet & { method: string; deliveredAt: string; digest?: string }) | null;
};

export function ReconciliationResearch({ recordKey }: { recordKey: string }) {
  const path = '/retention/' + encodeURIComponent(recordKey) + '/research';
  const [view, setView] = useState<ReconciliationResearchView>();
  const [readFailed, setReadFailed] = useState(false);
  const activeRead = useRef<AbortController | null>(null);
  const refresh = useCallback(() => {
    activeRead.current?.abort();
    setView(undefined);
    setReadFailed(false);
    if (document.hidden) return;
    const controller = new AbortController();
    activeRead.current = controller;
    api<ReconciliationResearchView>(path, { signal: controller.signal }).then(result => {
      if (!controller.signal.aborted) setView(result);
    }).catch(() => {
      if (!controller.signal.aborted) setReadFailed(true);
    });
  }, [path]);

  useEffect(() => {
    refresh();
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('focus', refresh);
    window.addEventListener(researchSettingsChanged, refresh);
    return () => {
      activeRead.current?.abort();
      activeRead.current = null;
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('focus', refresh);
      window.removeEventListener(researchSettingsChanged, refresh);
    };
  }, [refresh]);

  return <section className="research-choice" aria-label="后测复习单">
    <p className="field-help">当后台教研已启用时，本次对账摘要可用于生成复习单；授权状态在「学习设置」中管理。</p>
    {!view ? <div className="research-controls">
      {!readFailed ? <span role="status">正在读取…</span> :
        <><span role="alert">暂时无法读取本次教研摘要。</span> <button type="button" className="text-button" onClick={refresh}>重新读取</button></>}
    </div> : <>
      {!view.enabled && <p>后台教研已关闭。可在「学习设置」中启用后台教研。</p>}
      {view.enabled && view.allowed && <div className="research-sheet">
        {view.worksheet ? <>
          <WorksheetContents sheet={view.worksheet} />
          {view.worksheet.digest && <p>{view.worksheet.digest}</p>}
          <a href="#posttest-result">查看对账来源</a>
        </> : <p>{view.failure === 'model_unavailable' ? modelUnavailable : '此次摘要已开放，暂未生成复习单。'} <button type="button" className="text-button" onClick={refresh}>重新查看</button></p>}
      </div>}
    </>}
  </section>;
}
