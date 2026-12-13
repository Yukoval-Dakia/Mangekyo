import { createContext, useCallback, useContext, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { api, requestId } from './api';
import { CARE_PAUSE_CHANGED_EVENT, CarePauseContext, changeCarePause } from './shell/care-pause';
import { Icon } from './icons';
import { ReadState, useResource } from './workspace';

type Sheet = { id: string; title: string; steps: string[]; source: { href: string } };
const researchStatusCopy = {
  disabled: '后台整理已关闭。你可以随时重新开启。',
  paused: '安心暂停期间，后台整理会先停一停。',
  local_free: '后台整理可以在本机自动进行，不产生模型费用。',
  cloud_budget_zero: '目前只做基础整理。每日上限是 0 美元，深度整理和自动备课已暂停。',
  cloud_budget_active: '深度整理和自动备课可在空闲时运行，以你设定的每日上限为限。',
  cloud_budget_used: '今天的后台整理额度已用完，深度整理和自动备课将在明天恢复。',
  cloud_price_unavailable: '目前只做基础整理。确认云端模型的价格后，才能开始深度整理和自动备课。',
  model_unavailable: '目前只做基础整理。连接并授权模型后，可开启深度整理和自动备课。',
} as const;
type ResearchPreferences = {
  revision: number; enabled: boolean; jitPrep: boolean; dailyBudgetUsd: number; status: keyof typeof researchStatusCopy;
};
type ResearchUpdate = Partial<Pick<ResearchPreferences, 'enabled' | 'jitPrep' | 'dailyBudgetUsd'>>;
export const RESEARCH_SETTINGS_CHANGED_EVENT = 'research-settings-changed';

export { CARE_PAUSE_CHANGED_EVENT };
export const CarePauseHiddenContext = createContext(false);

export function Disclosure({ title, description, children, initiallyOpen = false,
}: {
  title: string; description?: string; children: ReactNode; initiallyOpen?: boolean;
}) {
  const [open, setOpen] = useState(initiallyOpen);
  const id = useId();
  return (
    <section className="settings-disclosure">
    <button type="button" className="settings-disclosure-button" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
      <span><strong>{title}</strong>{description && <small>{description}</small>}</span><Icon name="chevron" />
    </button>
    <div id={id} className="m3e-collapse" data-open={open} inert={!open}>
      <div className="m3e-collapse-inner">{open && children}</div>
    </div>
  </section>
  );
}

export function ResearchSettings({ hideCarePause }: { hideCarePause?: boolean }) {
  const hideFromContext = useContext(CarePauseHiddenContext);
  const { apply } = useContext(CarePauseContext);
  const omitCarePause = hideCarePause ?? hideFromContext;
  const resource = useResource<ResearchPreferences>('/research/settings');
  const care = useResource<{ pause: { active: boolean; expiresAt: string | null } }>(omitCarePause ? null : '/care/support');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [budgetDraft, setBudgetDraft] = useState<string | null>(null);
  const preferences = resource.data;
  const reloadCare = care.reload;

  const reloadPreferences = resource.reload;
  useEffect(() => {
    const syncCare = () => {
      if (!omitCarePause) reloadCare();
      reloadPreferences();
    };
    window.addEventListener(CARE_PAUSE_CHANGED_EVENT, syncCare);
    return () => window.removeEventListener(CARE_PAUSE_CHANGED_EVENT, syncCare);
  }, [omitCarePause, reloadCare, reloadPreferences]);
  async function save(update: ResearchUpdate) {
    if (!preferences || busy) return;
    setBusy(true);
    setMessage('');
    try {
      const saved = await api<ResearchPreferences>('/research/settings', {
        method: 'PUT', body: {
          revision: preferences.revision, enabled: preferences.enabled, ...update, requestId: requestId(),
          ...(update.dailyBudgetUsd && { confirmPaidResearch: true }),
        },
      });
      resource.replace(saved);
      if (update.dailyBudgetUsd !== undefined) setBudgetDraft(null);
      window.dispatchEvent(new CustomEvent(RESEARCH_SETTINGS_CHANGED_EVENT, { detail: saved.enabled }));
    } catch {
      setMessage('设置尚未保存，请核对当前状态后重试。');
      resource.reload();
    } finally { setBusy(false); }
  }
  async function togglePause() {
    setBusy(true);
    setMessage('');
    try {
      apply(await changeCarePause(!care.data?.pause.active));
    } catch { setMessage('未能确认安心暂停状态，请重试。'); }
    finally { setBusy(false); }
  }
  const budget = budgetDraft ?? String(preferences?.dailyBudgetUsd ?? 0);
  const validBudget = /^\d+(?:\.\d{1,4})?$/.test(budget) && Number(budget) <= 100;
  const statusCopy = preferences && (researchStatusCopy[preferences.status] ?? (
    preferences.enabled ? '后台整理会按你最近的学习情况自动调整。' : researchStatusCopy.disabled
  ));
  return (
    <>
    <ReadState resource={resource} />
    {preferences && (
      <>
      <label className="settings-toggle">
        <span><strong>自动后台整理与备课</strong><small>空闲时根据目标、学习记录和已授权资料整理教材。前台学习始终自动让路。</small></span>
        <input type="checkbox" role="switch" checked={preferences.enabled} disabled={busy} onChange={e => void save({ enabled: e.target.checked })} />
      </label>
      <label className="settings-toggle">
        <span><strong>开课与做题前自动即时备课</strong><small>进入新题或新主题前，提前准备要点、错因提醒和参考素材，不必每次从零开始</small></span>
        <input type="checkbox" role="switch" checked={preferences.jitPrep} disabled={busy} onChange={e => void save({ jitPrep: e.target.checked })} />
      </label>
            {!omitCarePause && (
              <div className="research-controls">
        {care.data?.pause.active && (
                  <span role="status">安心暂停已开启{care.data.pause.expiresAt && `，至 ${new Date(care.data.pause.expiresAt).toLocaleString()}`}</span>
                )}
        <button type="button" className="tonal-button" disabled={busy || !care.data} onClick={() => void togglePause()}>
          {care.data?.pause.active ? '恢复后台整理' : '安心暂停 24 小时'}
        </button>
        <p className="field-help">暂停期间不整理也不催练，学习记录原样保留；24 小时后自动恢复。</p>
      </div>
            )}
      <p className="field-help" role="status">{statusCopy}</p>
      {preferences.dailyBudgetUsd !== undefined && (
        <div className="research-controls">
          <label>
            每日后台教研预算上限（美元）
            <input type="number" min="0" max="100" step="0.0001" inputMode="decimal" value={budget} disabled={busy}
              onChange={event => setBudgetDraft(event.target.value)} />
          </label>
          <p className="field-help">
            保存大于 0 的金额，即允许教研团在这个上限内使用付费模型。设为 0 可随时停止后续付费调用。
          </p>
          <button type="button" className="tonal-button"
            disabled={busy || !validBudget || Number(budget) === preferences.dailyBudgetUsd}
            onClick={() => void save({ dailyBudgetUsd: Number(budget) })}>
            确认并保存上限
          </button>
        </div>
      )}
    </>)}
    {message && (
        <p role="alert" className="error-text">{message}</p>
      )}
  </>
  );
}

function WorksheetContents({ sheet }: { sheet: Sheet }) {
  return (
    <>
    <h3>{sheet.title}</h3>
    <p className="field-help">根据你这次的真实作答整理，先回看最影响下一步的地方。</p>
    <ol>{sheet.steps.map((step, i) => (
          <li key={i}>{step}</li>))}</ol>
  </>
  );
}

type WorksheetFailure = 'model_unavailable';
const modelUnavailable = '当前没有可用的教研模型，未生成复习单。';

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
    window.addEventListener(RESEARCH_SETTINGS_CHANGED_EVENT, refresh);
    return () => {
      activeRead.current?.abort();
      activeRead.current = null;
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('focus', refresh);
      window.removeEventListener(RESEARCH_SETTINGS_CHANGED_EVENT, refresh);
    };
  }, [refresh]);

  return (
    <section className="research-choice" aria-label="后测复习单">
    <p className="field-help">当后台教研已启用时，本次对账摘要可用于生成复习单；授权状态在「学习设置」中管理。</p>
    {!view ? (
        <div className="research-controls">
      {!readFailed ? (
            <span role="status">正在读取…</span>
          ) : (
            <><span role="alert">暂时无法读取本次教研摘要。</span>{' '}
              <button type="button" className="text-button" onClick={refresh}>重新读取</button></>
          )}
    </div>
      ) : (
        <>
      {!view.enabled && <p>后台教研已关闭。可在「学习设置」中启用后台教研。</p>}
      {view.enabled && view.allowed && (
            <div className="research-sheet">
        {view.worksheet ? (
                <>
          <WorksheetContents sheet={view.worksheet} />
          {view.worksheet.digest && <p>{view.worksheet.digest}</p>}
          <a href="#posttest-result">查看对账来源</a>
        </>
              ) : (
                <p>{view.failure === 'model_unavailable' ? modelUnavailable : '此次摘要已开放，暂未生成复习单。'}{' '} <button type="button" className="text-button" onClick={refresh}>重新查看</button></p>
              )}
      </div>
          )}
    </>
      )}
  </section>
  );
}
