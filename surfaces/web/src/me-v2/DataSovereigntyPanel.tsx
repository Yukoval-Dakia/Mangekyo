import { useEffect, useState } from 'react';
import { api, ApiError, downloadLearnerArchive, requestId } from '../api';
import { Icon } from '../icons';
import { purposePresets, readStoredPurpose, rememberPurpose, type IntakePurpose } from '../intake-purpose';
import { ResearchSettings } from '../research';
import { Banner, Button, Chip, ConnectedGroup, Disclosure, SurfaceCard } from '../ui';
import { WorkspaceAccessPanel } from '../workspace-access';
import { AboutUpdatesPanel } from './AboutUpdatesPanel';
import { ContextPreviewPanel } from './ContextPreviewPanel';
import { ModelBudgetPanel } from './ModelBudgetPanel';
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

  async function togglePause(active: boolean) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await api(active ? '/care/pause/resume' : '/care/pause', {
        method: 'POST',
        body: { requestId: requestId() },
      });
      await load();
    } catch {
      setError(active ? '恢复尚未确认，请稍后再试。' : '开启安心暂停未成功，请稍后再试。');
    } finally {
      setBusy(false);
    }
  }

  return { state, support, busy, error, togglePause };
}

function CareSafetyCard() {
  const { state, support, busy, error, togglePause } = useCareSupport();
  if (state === 'unsupported') return null;
  const active = Boolean(support?.pause?.active);
  const card = support?.card;

  return (
    <SurfaceCard as="section" className="me-v2-card me-v2-care-top" aria-labelledby="me-v2-care-title">
      <div className="me-v2-card-head">
        <div>
          <div className="me-v2-goal-title-row">
            <h2 id="me-v2-care-title">安心暂停与支持</h2>
            {active && <Chip tone="amber">已暂停 24 小时</Chip>}
          </div>
          <p className="me-v2-card-sub">
            觉得疲惫或压力大时，可随时一键暂停后台整理与学习提醒，学习记录保持不变。
          </p>
        </div>
        {state === 'ready' && (
          <Button
            variant={active ? 'filled' : 'tonal'}
            loading={busy}
            onClick={() => void togglePause(active)}
          >
            {active ? '恢复学习节奏' : '安心暂停 24 小时'}
          </Button>
        )}
      </div>

      {active && (
        <Banner tone="amber">
          <Icon name="lock" /> 当前处于「安心暂停」状态，后台整理与催练已停止
          {support?.pause?.expiresAt ? `（预计至 ${new Date(support.pause.expiresAt).toLocaleString()}）` : ''}。
        </Banner>
      )}

      {card && (
        <div className="me-v2-care-card">
          <p><strong>{card.title ?? '需要支持时'}</strong></p>
          {card.safetyQuestion && <p className="me-v2-copy">{card.safetyQuestion}</p>}
          {card.trustedContact && <p className="me-v2-copy">{card.trustedContact}</p>}
          {card.localEmergencyGuidance && <p className="me-v2-copy">{card.localEmergencyGuidance}</p>}
        </div>
      )}

      {error && <Banner tone="danger">{error}</Banner>}
    </SurfaceCard>
  );
}

const PRIMARY_PURPOSES: readonly IntakePurpose[] = ['learning', 'save_only'];
const ENHANCED_PURPOSES: readonly IntakePurpose[] = ['turn_only', 'ephemeral_24h'];

function DataPurposeCard() {
  const [purpose, setPurpose] = useState<IntakePurpose>(readStoredPurpose);
  const [message, setMessage] = useState('');
  const isEnhanced = ENHANCED_PURPOSES.includes(purpose);

  useEffect(() => {
    const read = () => setPurpose(readStoredPurpose());
    window.addEventListener('storage', read);
    document.addEventListener('focusin', read);
    return () => {
      window.removeEventListener('storage', read);
      document.removeEventListener('focusin', read);
    };
  }, []);

  function selectPurpose(next: IntakePurpose) {
    rememberPurpose(next);
    const saved = readStoredPurpose();
    setPurpose(saved);
    setMessage(saved === next ? '' : '当前浏览器无法保存默认用途。');
  }

  return (
    <SurfaceCard as="article" className="me-v2-card" aria-labelledby="me-v2-purpose">
      <div className="me-v2-card-head">
        <div>
          <h2 id="me-v2-purpose">新材料默认怎么用</h2>
          <p className="me-v2-card-sub">当前默认 · {purposePresets[purpose].label}</p>
        </div>
      </div>

      <ConnectedGroup
        role="radiogroup"
        ariaLabel="默认材料用途"
        value={PRIMARY_PURPOSES.includes(purpose) ? purpose : ('' as IntakePurpose)}
        onChange={selectPurpose}
        options={PRIMARY_PURPOSES.map(choice => ({
          value: choice,
          label: purposePresets[choice].label,
        }))}
      />

      <p className="me-v2-foot" id="me-purpose-description">{purposePresets[purpose].privacy}</p>

      <Disclosure
        variant="inline"
        defaultOpen={isEnhanced}
        summary="仅本轮 / 临时保存"
      >
        <div className="me-v2-enhanced-purpose">
          <ConnectedGroup
            role="radiogroup"
            size="sm"
            ariaLabel="仅本轮或临时保存"
            value={isEnhanced ? purpose : ('' as IntakePurpose)}
            onChange={selectPurpose}
            options={ENHANCED_PURPOSES.map(choice => ({
              value: choice,
              label: purposePresets[choice].label,
            }))}
          />
          <p className="me-v2-foot">仅本轮：仅在你主动附给同伴的那一轮可见；临时保存：处理完或 24 小时后自动清除原件。</p>
        </div>
      </Disclosure>

      {message && <Banner tone="danger">{message}</Banner>}
    </SurfaceCard>
  );
}

function DataExportCard() {
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');

  async function handleExport() {
    if (busy) return;
    setBusy(true);
    setStatus('');
    setError('');
    try {
      const res = await downloadLearnerArchive();
      setStatus(`已下载 ${res.filename}（含 ${res.factCount} 条学习记录、${res.derivationCount} 条分析结论）。`);
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : '导出失败，请检查本机服务后重试。');
    } finally {
      setBusy(false);
    }
  }

  return (
    <SurfaceCard as="article" className="me-v2-card" aria-labelledby="me-v2-export">
      <div className="me-v2-card-head">
        <div>
          <h2 id="me-v2-export">导出我的全部学习数据</h2>
          <p className="me-v2-card-sub">包含全部有效学习记录、修改历史与分析结论（含来源与用途说明）。</p>
        </div>
        <Button variant="tonal" loading={busy} onClick={() => void handleExport()}>
          下载个人归档
        </Button>
      </div>
      <p className="me-v2-foot">不含已永久删除的内容，也不含 24 小时临时不留存的原件。</p>
      {status && <Banner tone="sage">{status}</Banner>}
      {error && <Banner tone="danger">{error}</Banner>}
    </SurfaceCard>
  );
}

export function DataSovereigntyPanel({
  settings,
  onOpenSettings,
  renderNotionSettings,
  renderErasure,
  onNavigate,
}: DataSovereigntyPanelProps) {
  const params = new URLSearchParams(location.search);
  const initialSection = params.get('section');
  const [accessOpen, setAccessOpen] = useState(() => initialSection === 'data');
  const [modelsOpen, setModelsOpen] = useState(() => initialSection === 'models');
  const [aboutOpen, setAboutOpen] = useState(() => initialSection === 'about');
  const [notionReturn] = useState(() => params.has('notion'));

  useEffect(() => {
    const sync = () => {
      const next = new URLSearchParams(location.search).get('section');
      if (next === 'data') setAccessOpen(true);
      if (next === 'models') setModelsOpen(true);
      if (next === 'about') setAboutOpen(true);
    };
    window.addEventListener('popstate', sync);
    return () => window.removeEventListener('popstate', sync);
  }, []);

  return (
    <div className="me-v2-stack">
      <CareSafetyCard />
      <DataPurposeCard />
      <DataExportCard />

      <div className="me-v2-disclosures">
        <Disclosure
          open={modelsOpen}
          onOpenChange={setModelsOpen}
          summary={<><strong>模型与后台整理</strong><span>配置同伴模型、任务分流与自动备课开关。</span></>}
        >
          <div className="me-v2-disclosure-body">
            <ModelBudgetPanel settings={settings} onOpenSettings={onOpenSettings} onNavigate={onNavigate} />
          </div>
        </Disclosure>

        <Disclosure
          open={accessOpen}
          onOpenChange={setAccessOpen}
          summary={<><strong>学习记录授权</strong><span>查看同伴能用哪些记录，或随时撤回教学授权。</span></>}
        >
          <div className="me-v2-disclosure-body">
            <WorkspaceAccessPanel onNavigate={onNavigate} />
          </div>
        </Disclosure>

        {renderNotionSettings && (
          <Disclosure
            defaultOpen={notionReturn}
            summary={<><strong>Notion 连接</strong><span>授权同伴只读你指定的 Notion 笔记。</span></>}
          >
            <div className="me-v2-disclosure-body">{renderNotionSettings()}</div>
          </Disclosure>
        )}

        <Disclosure summary={<><strong>上下文透明预览</strong><span>查看各界面实际会带入哪些学习记忆块与隐私拦截结果。</span></>}>
          <div className="me-v2-disclosure-body">
            <ContextPreviewPanel />
          </div>
        </Disclosure>

        <Disclosure summary={<><strong>原件删除进度</strong><span>查看已发起的永久删除请求与清理状态。</span></>}>
          <div className="me-v2-disclosure-body">
            {renderErasure
              ? <div className="me-v2-slot">{renderErasure()}</div>
              : <p className="me-v2-empty-inline">暂时无法查看原件删除请求。</p>}
          </div>
        </Disclosure>

        <Disclosure summary={<><strong>后台资料保留期</strong><span>设置空闲分析资料的保留天数。</span></>}>
          <div className="me-v2-disclosure-body">
            <ResearchSettings privacy />
          </div>
        </Disclosure>

        <Disclosure
          open={aboutOpen}
          onOpenChange={setAboutOpen}
          summary={<><strong>版本与安全更新</strong><span>查看当前版本、检查更新与安全回退。</span></>}
        >
          <div className="me-v2-disclosure-body">
            <AboutUpdatesPanel />
          </div>
        </Disclosure>
      </div>
    </div>
  );
}
