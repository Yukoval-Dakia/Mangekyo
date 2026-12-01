import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { WorkbookFeedback } from '../../../modules/activity/workbook-values.ts';
import { api, ApiError, requestId } from './api';
import { Disclosure } from './components/Disclosure';
import { ExpectedView } from './expected-view';
import { ReadState, useResource } from './workspace';

type ScoutOffer = { route: string; maxRetentionDays: number; maxPerCallMicros: number };
type ScoutBudget = ScoutOffer & { limitMicros: number; expiresAtMs: number };
type Receipt = { revision: number; enabled: boolean; scoutBudget?: ScoutBudget | null; scoutOffer?: ScoutOffer; heldUsdMicros?: string; settledUsdMicros?: string } | { revision: number; allowed: boolean };
type Sheet = { id: string; title: string; steps: string[]; tier: number; cost: number; source: { href: string } };
type Source = { paperTitle: string; questionNumber: number; prompt: string; feedback: WorkbookFeedback };

const researchSettingsChanged = 'research-settings-changed';

function ResearchChoice({ path, field, label, help, children, onSaved }: {
  path: string;
  field: 'enabled' | 'allowed';
  label: string;
  help: string;
  onSaved?: () => void;
  children?: (allowed: boolean, revision: number, refresh: () => void) => ReactNode;
}) {
  const [receipt, setReceipt] = useState<Receipt>();
  const [choice, setChoice] = useState<boolean>();
  const [version, setVersion] = useState(0);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [readFailed, setReadFailed] = useState(false);
  const current = receipt && ('enabled' in receipt ? receipt.enabled : receipt.allowed);

  function refresh() {
    setReceipt(undefined);
    setReadFailed(false);
    setVersion(n => n + 1);
  }

  useEffect(() => {
    const controller = new AbortController();
    api<Receipt>(path, { signal: controller.signal }).then(result => {
      if (!controller.signal.aborted) setReceipt(result);
    }).catch(() => {
      if (!controller.signal.aborted) setReadFailed(true);
    });
    return () => controller.abort();
  }, [path, version]);

  async function save() {
    if (!receipt || choice === undefined || busy) return;
    setBusy(true);
    setMessage('');
    try {
      setReceipt(await api<Receipt>(path, { method: 'PUT', body: {
        revision: receipt.revision, requestId: requestId(), [field]: choice, ...(field === 'enabled' && {scoutBudget: null}),
      } }));
      setChoice(undefined);
      onSaved?.();
    } catch (error) {
      setMessage(error instanceof ApiError && error.status === 409
        ? '版本已更新。已保留你的选择，请核对当前状态。'
        : '未能确认保存结果。请核对当前状态后重试。');
      refresh();
    } finally {
      setBusy(false);
      if (field === 'enabled') window.dispatchEvent(new Event(researchSettingsChanged));
    }
  }

  return <section className="research-choice">
    <label className="workbook-check">
      <input type="checkbox" checked={choice ?? current ?? false} disabled={!receipt || busy}
        onChange={event => { setChoice(event.target.checked); setMessage(''); }} />
      <strong>{label}</strong>
    </label>
    <p className="field-help">{help}</p>
    {receipt && 'enabled' in receipt && <>
      {receipt.scoutBudget && <p>{receipt.scoutBudget.expiresAtMs > Date.now() ? '已授权前哨将开放作答的卷名和作答摘要发送至' : '前哨授权已到期，原接收方为'} {receipt.scoutBudget.route}。
        每次最多 {dollars(receipt.scoutBudget.maxPerCallMicros)}，累计最多 {dollars(receipt.scoutBudget.limitMicros)}，最多保留 {receipt.scoutBudget.maxRetentionDays} 天，
        有效至 {new Date(receipt.scoutBudget.expiresAtMs).toLocaleString()}。</p>}
      {receipt.settledUsdMicros !== undefined && <p>累计实付 {dollars(receipt.settledUsdMicros)}。
        {receipt.heldUsdMicros !== undefined && ` 待核费用已占用 ${dollars(receipt.heldUsdMicros)}。`}</p>}
    </>}
    <div className="research-controls">
      <span role="status">{readFailed ? '无法读取当前状态' : !receipt ? '正在读取…' :
        field === 'enabled' ? (current ? '当前已启用' : '当前已关闭') : (current ? '本次作答已开放' : '本次作答未授权')}</span>
      {readFailed ? <button type="button" className="text-button" onClick={refresh}>重新读取</button> :
        <button type="button" className="text-button" disabled={!receipt || choice === undefined || current === choice || busy}
          onClick={() => void save()}>{busy ? '保存中…' : field === 'enabled' ? '保存教研设置' : '保存本次授权'}</button>}
    </div>
    {receipt && 'enabled' in receipt && receipt.scoutOffer && receipt.enabled && <ScoutGrant key={receipt.revision}
      offer={receipt.scoutOffer} current={receipt.scoutBudget} revision={receipt.revision} refresh={refresh} />}
    {message && <p role="alert" className="error-text">{message}</p>}
    {receipt && children?.(Boolean(current), receipt.revision, refresh)}
  </section>;
}

const microsPerDollar = 1_000_000;

function dollars(micros: number | string) {
  return `${new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 6 }).format(Number(micros) / microsPerDollar)} 美元`;
}

function parseDollars(value: string) {
  const parts = /^(\d+)(?:\.(\d{1,6}))?$/.exec(value.trim());
  if (!parts) return Number.NaN;
  const micros = Number(parts[1]) * microsPerDollar + Number((parts[2] ?? '').padEnd(6, '0'));
  return Number.isSafeInteger(micros) ? micros : Number.NaN;
}

function ScoutGrant({ offer, current, revision, refresh }: {
  offer: ScoutOffer; current: ScoutBudget | null | undefined; revision: number; refresh: () => void;
}) {
  const [limit, setLimit] = useState('');
  const [until, setUntil] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef<{ body: string; id: string } | null>(null);
  const expiresAtMs = Date.parse(until);
  const limitMicros = parseDollars(limit);
  const valid = limitMicros >= offer.maxPerCallMicros && expiresAtMs > Date.now();

  async function save(grant: boolean) {
    if (busy || (grant && !valid)) return;
    const scoutBudget = grant ? { ...offer, limitMicros, expiresAtMs } : null;
    const body = JSON.stringify({ revision, enabled: true, scoutBudget });
    if (pending.current?.body !== body) pending.current = { body, id: requestId() };
    setBusy(true);
    setError('');
    try {
      await api('/research/settings', {method: 'PUT', body: {revision, enabled: true, scoutBudget, requestId: pending.current.id}});
      refresh();
      window.dispatchEvent(new Event(researchSettingsChanged));
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) refresh();
      else setError('尚未收到保存回执，可重试同一操作。');
    } finally { setBusy(false); }
  }

  return <Disclosure className="research-sheet" summary="付费复习筛选授权">
    <p>接收方 {offer.route} 会收到已开放作答的标识、卷名、提交时间和首道错题序号，用于选择复习任务。
      最多留存 {offer.maxRetentionDays} 天，每次最多 {dollars(offer.maxPerCallMicros)}。</p>
    <p className="field-help">累计上限包含已支付和待核对的费用。</p>
    <div className="settings-grid">
      <label className="field">累计上限（美元）<input inputMode="decimal" value={limit}
        onChange={e => setLimit(e.target.value)} /></label>
      <label className="field">授权到期时间<input type="datetime-local" value={until} onChange={e => setUntil(e.target.value)} /></label>
    </div>
    <div className="research-controls">
      <button type="button" className="tonal-button" disabled={busy || !valid} onClick={() => void save(true)}>确认授权</button>
      {current && <button type="button" className="text-button" disabled={busy} onClick={() => void save(false)}>撤回付费授权</button>}
    </div>
    {error && <p role="alert">{error}</p>}
  </Disclosure>;
}

export function ResearchSettings() {
  return <ResearchChoice path="/research/settings" field="enabled" label="启用后台教研"
    help="从这里启用时只运行本地教研。关闭会撤回付费复习筛选授权。你可以在原卷或后测对账中逐次开放作答。" />;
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
const modelUnavailable = '当前没有可用的教研模型或额度，未生成复习单。';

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
