import { useEffect, useState } from 'react';
import { api, ApiError, downloadLearnerArchive } from '../api';
import { Disclosure } from '../components/Disclosure';
import { Icon } from '../icons';
import { purposeChoices, purposePresets, readStoredPurpose, rememberPurpose, type IntakePurpose } from '../intake-purpose';
import { ResearchSettings } from '../research';
import { WorkspaceAccessPanel } from '../workspace-access';
import type { DataSovereigntyPanelProps } from './types';

type CarePauseState = {
  active: boolean;
  scope: string;
  expiresAt: string | null;
  revision?: number;
};

type CrisisSupportCard = {
  version?: string;
  title?: string;
  safetyQuestion?: string;
  trustedContact?: string;
  localEmergencyGuidance?: string;
  regionQuestion?: string;
  noAutomaticThirdPartyContact?: boolean;
  noPermanentProfile?: boolean;
  noHarmContent?: boolean;
};

type CareSupport = {
  card?: CrisisSupportCard;
  pause?: CarePauseState;
};

function useCareSupport() {
  const [state, setState] = useState<'loading' | 'ready' | 'unavailable' | 'unsupported'>('loading');
  const [support, setSupport] = useState<CareSupport | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function load(signal?: AbortSignal) {
    try {
      const result = await api<CareSupport>('/care/support', signal ? { signal, cache: 'no-store' } : { cache: 'no-store' });
      if (signal?.aborted) return;
      setSupport(result);
      setState('ready');
    } catch (failure) {
      if (signal?.aborted) return;
      if (failure instanceof ApiError && failure.status === 404) setState('unsupported');
      else setState('unavailable');
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, []);

  async function resume() {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await api('/care/pause/resume', { method: 'POST', body: {} });
      await load();
    } catch {
      setError('恢复尚未被确认，请稍后再试。');
    } finally {
      setBusy(false);
    }
  }

  return { state, support, busy, error, resume };
}

function DataPurposeCard() {
  const [purpose, setPurpose] = useState(readStoredPurpose);
  const [message, setMessage] = useState('');
  return (
    <article className="me-v2-card" aria-labelledby="me-v2-purpose">
      <div className="me-v2-card-head">
        <div>
          <h2 id="me-v2-purpose">交入材料的默认用途</h2>
          <p className="me-v2-card-sub">用于此浏览器的新交入。交入时可以为这一次另选用途。</p>
        </div>
      </div>
      <label className="me-v2-purpose-field">
        <span id="me-purpose-label">默认用途</span>
        <select value={purpose} aria-labelledby="me-purpose-label" aria-describedby="me-purpose-description" onChange={event => {
          const next = event.target.value as IntakePurpose;
          rememberPurpose(next);
          const saved = readStoredPurpose();
          setPurpose(saved);
          setMessage(saved === next ? '默认用途已保存。' : '这个浏览器无法保存默认用途。');
        }}>
          {purposeChoices.map(choice => <option key={choice} value={choice}>{purposePresets[choice].label}</option>)}
        </select>
      </label>
      <p className="me-v2-foot" id="me-purpose-description">{purposePresets[purpose].privacy}</p>
      <p role="status" className="me-v2-foot me-v2-purpose-status">{message}</p>
    </article>
  );
}

function ErasureCard({ render }: { render?: (() => React.ReactNode) | undefined }) {
  const { state, support, busy, error, resume } = useCareSupport();
  return (
    <article className="me-v2-card" aria-labelledby="me-v2-erasure">
      <div className="me-v2-card-head">
        <div>
          <h3 id="me-v2-erasure">原件删除</h3>
          <p className="me-v2-card-sub">查看已提交的删除请求与清除进度。</p>
        </div>
      </div>
      {state === 'ready' && support?.pause?.active && support.card && (
        <div className="me-v2-care-card">
          <p>
            <Icon name="lock" /> <strong>{support.card.title ?? '需要帮助'}</strong>
          </p>
          {support.card.safetyQuestion && <p className="me-v2-copy">{support.card.safetyQuestion}</p>}
          {support.card.trustedContact && <p className="me-v2-copy">{support.card.trustedContact}</p>}
          {support.card.localEmergencyGuidance && (
            <p className="me-v2-copy">{support.card.localEmergencyGuidance}</p>
          )}
        </div>
      )}
      {state === 'ready' && support?.pause?.active && (
        <div className="me-v2-pause" role="status">
          <p>
            <Icon name="lock" /> 当前处于「安心暂停」状态，后台教研与催练已停止。
            {support.pause.expiresAt && ` 预计至 ${new Date(support.pause.expiresAt).toLocaleString()}。`}
          </p>
          <button type="button" className="me-v2-tonal" disabled={busy} onClick={() => void resume()}>
            {busy ? '正在恢复…' : '恢复后台教研与催练'}
          </button>
          {error && <p role="alert" className="me-v2-alert">{error}</p>}
        </div>
      )}
      {render ? (
        <div className="me-v2-slot">{render()}</div>
      ) : (
        <p className="me-v2-empty-inline">
          暂时无法查看原件删除请求。
        </p>
      )}
    </article>
  );
}

function DataExportCard() {
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  async function handleExport() {
    if (busy) return;
    setBusy(true); setStatus(''); setError('');
    try {
      const res = await downloadLearnerArchive();
      setStatus(`已下载 ${res.filename}（${res.factCount} 条记录，${res.derivationCount} 条派生判断，水位 ${res.deletionWatermark}）。`);
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : '导出失败，请检查本机服务后重试。');
    } finally { setBusy(false); }
  }
  return (
    <article className="me-v2-card" aria-labelledby="me-v2-export">
      <div className="me-v2-card-head">
        <div>
          <h2 id="me-v2-export">导出我的全部学习数据</h2>
          <p className="me-v2-card-sub">包含全部有效学习记录、修订历史、有效与历史派生判断（含来源/方法/用途）及删除水位标记。</p>
        </div>
        <button type="button" className="me-v2-pill-button" disabled={busy} onClick={() => void handleExport()}>
          {busy ? '正在导出…' : '下载 JSON 归档'}
        </button>
      </div>
      <p className="me-v2-foot">不含已永久删除的内容与 24 小时临时不留存（ephemeral_24h）载荷。</p>
      {status && <p role="status" className="me-v2-campaign-notice is-ok">{status}</p>}
      {error && <p role="alert" className="me-v2-alert">{error}</p>}
    </article>
  );
}

export function DataSovereigntyPanel({ renderNotionSettings, renderErasure, onNavigate }: DataSovereigntyPanelProps) {
  const [accessOpen, setAccessOpen] = useState(
    () => new URLSearchParams(location.search).get('section') === 'data',
  );
  const [notionReturn] = useState(() => new URLSearchParams(location.search).has('notion'));
  return (
    <div className="me-v2-stack">
      <DataPurposeCard />
      <DataExportCard />
      <div className="me-v2-disclosures">
        <Disclosure open={accessOpen} onOpenChange={setAccessOpen}
          summary={<><strong>学习记录授权</strong><span>查看同伴能用哪些记录，或撤回教学授权。</span></>}>
          {accessOpen && <WorkspaceAccessPanel onNavigate={onNavigate} />}
        </Disclosure>
        {renderNotionSettings && <Disclosure defaultOpen={notionReturn}
          summary={<><strong>Notion 连接</strong><span>选择同伴可读取的页面。</span></>}>
          <div className="me-v2-disclosure-body">{renderNotionSettings()}</div>
        </Disclosure>}
        <Disclosure summary={<><strong>删除进度</strong><span>查看已发起的原件删除请求。</span></>}>
          <ErasureCard render={renderErasure} />
        </Disclosure>
        <ResearchSettings privacy />
      </div>
    </div>
  );
}
