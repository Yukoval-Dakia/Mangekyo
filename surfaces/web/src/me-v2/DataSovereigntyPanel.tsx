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

type CareSupport = {
  card?: { title?: string; safetyQuestion?: string; trustedContact?: string; localEmergencyGuidance?: string };
  pause?: { active: boolean; scope: string; expiresAt: string | null };
};

const PRIMARY_PURPOSES: readonly IntakePurpose[] = ['learning', 'save_only'];
const ENHANCED_PURPOSES: readonly IntakePurpose[] = ['turn_only', 'ephemeral_24h'];

function CareSafetyCard() {
  const [state, setState] = useState<'loading' | 'ready' | 'unavailable' | 'unsupported'>('loading');
  const [support, setSupport] = useState<CareSupport | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function load(signal?: AbortSignal) {
    try {
      const result = await api<CareSupport>('/care/support', { cache: 'no-store', ...(signal ? { signal } : {}) });
      if (signal?.aborted) return;
      setSupport(result);
      setState('ready');
    } catch (failure) {
      if (!signal?.aborted) setState(failure instanceof ApiError && failure.status === 404 ? 'unsupported' : 'unavailable');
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
      await api(active ? '/care/pause/resume' : '/care/pause', { method: 'POST', body: { requestId: requestId() } });
      await load();
    } catch {
      setError(active ? '恢复尚未确认，请稍后再试。' : '开启安心暂停未成功，请稍后再试。');
    } finally { setBusy(false); }
  }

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
          <p className="me-v2-card-sub">觉得疲惫或压力大时，可随时一键暂停后台整理与学习提醒，学习记录保持不变。</p>
        </div>
        {state === 'ready' && (
          <Button variant={active ? 'filled' : 'tonal'} loading={busy} onClick={() => void togglePause(active)}>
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
        role="radiogroup" ariaLabel="默认材料用途"
        value={PRIMARY_PURPOSES.includes(purpose) ? purpose : ('' as IntakePurpose)} onChange={selectPurpose}
        options={PRIMARY_PURPOSES.map(choice => ({ value: choice, label: purposePresets[choice].label }))}
      />
      <p className="me-v2-foot" id="me-purpose-description">{purposePresets[purpose].privacy}</p>
      <Disclosure variant="inline" defaultOpen={isEnhanced} summary="仅本轮 / 临时保存">
        <div className="me-v2-enhanced-purpose">
          <ConnectedGroup
            role="radiogroup" size="sm" ariaLabel="仅本轮或临时保存"
            value={isEnhanced ? purpose : ('' as IntakePurpose)} onChange={selectPurpose}
            options={ENHANCED_PURPOSES.map(choice => ({ value: choice, label: purposePresets[choice].label }))}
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
  const [notice, setNotice] = useState<{ tone: 'sage' | 'danger'; text: string } | null>(null);

  async function handleExport() {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    try {
      const res = await downloadLearnerArchive();
      setNotice({ tone: 'sage', text: `已下载 ${res.filename}（含 ${res.factCount} 条学习记录、${res.derivationCount} 条分析结论）。` });
    } catch (failure) {
      setNotice({ tone: 'danger', text: failure instanceof ApiError ? failure.message : '导出失败，请检查本机服务后重试。' });
    } finally { setBusy(false); }
  }

  return (
    <SurfaceCard as="article" className="me-v2-card" aria-labelledby="me-v2-export">
      <div className="me-v2-card-head">
        <div>
          <h2 id="me-v2-export">导出我的全部学习数据</h2>
          <p className="me-v2-card-sub">包含全部有效学习记录、修改历史与分析结论（含来源与用途说明）。</p>
        </div>
        <Button variant="tonal" loading={busy} onClick={() => void handleExport()}>下载个人归档</Button>
      </div>
      <p className="me-v2-foot">不含已永久删除的内容，也不含 24 小时临时不留存的原件。</p>
      {notice && <Banner tone={notice.tone}>{notice.text}</Banner>}
    </SurfaceCard>
  );
}

type MoltResult = {
  seasonLabel: string; dryRun: boolean; retiredCount: number; preservedPlaybookCount: number; summary: string;
};
type CapsuleResult = {
  seasonLabel: string; exportedAt: string; deletionWatermark: string; markdown: string; svg: string; sha256: string;
  preservedPlaybooks: readonly { id: string; title?: string; strategyId?: string }[];
  replayStream: { schemaVersion: string; exportedAt: string; deletionWatermark: string; events: readonly unknown[] };
};
type VerifyResult = {
  ok: boolean; replayedFactCount: number; preservedPlaybookCount: number;
  digestValid: boolean; watermarkSafe: boolean; errors: readonly string[];
};

function SeasonMoltCapsuleCard() {
  const [seasonLabel, setSeasonLabel] = useState(() => `${new Date().getFullYear()}-换季`);
  const [gradePrefix, setGradePrefix] = useState('');
  const [busy, setBusy] = useState('');
  const [molt, setMolt] = useState<MoltResult | null>(null);
  const [capsule, setCapsule] = useState<CapsuleResult | null>(null);
  const [verify, setVerify] = useState<VerifyResult | null>(null);
  const [error, setError] = useState('');

  async function runMolt(dryRun: boolean) {
    if (busy) return;
    setBusy(dryRun ? 'preview' : 'molt');
    setError('');
    try {
      const body = {
        requestId: requestId(), seasonLabel: seasonLabel.trim() || `${new Date().getFullYear()}-换季`,
        ...(gradePrefix.trim() ? { retiredGradePrefix: gradePrefix.trim() } : {}), dryRun,
      };
      setMolt(await api<MoltResult>('/sovereignty/season-molt', { method: 'POST', body }));
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : '换季蜕皮未能完成，请稍后重试。');
    } finally { setBusy(''); }
  }

  async function exportCapsule() {
    if (busy) return;
    setBusy('capsule');
    setError('');
    try {
      const qs = seasonLabel.trim() ? `?seasonLabel=${encodeURIComponent(seasonLabel.trim())}` : '';
      const data = await api<CapsuleResult>(`/sovereignty/capsule${qs}`, { cache: 'no-store' });
      setCapsule(data);
      setVerify(null);
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const href = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = href;
      link.download = `mangekyo-mind-capsule-${data.exportedAt.slice(0, 10)}.json`;
      link.click();
      URL.revokeObjectURL(href);
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : '导出双层心智胶囊失败，请稍后重试。');
    } finally { setBusy(''); }
  }

  async function verifyReplay() {
    if (busy) return;
    setBusy('verify');
    setError('');
    try {
      const target = capsule ?? (await api<CapsuleResult>('/sovereignty/capsule', { cache: 'no-store' }));
      if (!capsule) setCapsule(target);
      setVerify(await api<VerifyResult>('/sovereignty/capsule/verify-replay', { method: 'POST', body: { capsule: target } }));
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : '重放校验未能完成，请稍后重试。');
    } finally { setBusy(''); }
  }

  return (
    <SurfaceCard as="article" className="me-v2-card" aria-labelledby="me-v2-sovereignty-capsule">
      <div className="me-v2-card-head">
        <div>
          <h2 id="me-v2-sovereignty-capsule">季节蜕皮与六年双层心智胶囊</h2>
          <p className="me-v2-card-sub">
            换季退役旧年级过期假设，完整保留跨年有效教法，并导出可离线重放的双层归档。
          </p>
        </div>
        {capsule && <Chip tone="sage">SHA-256 · {capsule.sha256.slice(0, 10)}</Chip>}
      </div>
      <div className="me-v2-context-controls">
        <label className="field">
          <span>学期标签</span>
          <input value={seasonLabel} onChange={e => setSeasonLabel(e.currentTarget.value)} placeholder="如 2026-秋" />
        </label>
        <label className="field">
          <span>退役年级前缀（可选）</span>
          <input value={gradePrefix} onChange={e => setGradePrefix(e.currentTarget.value)} placeholder="如 高一 / 七年级" />
        </label>
      </div>
      <div className="me-v2-goal-actions">
        <Button size="sm" variant="tonal" loading={busy === 'preview'} onClick={() => void runMolt(true)}>
          预览本季蜕皮
        </Button>
        <Button size="sm" variant="filled" loading={busy === 'molt'} onClick={() => void runMolt(false)}>
          执行换季蜕皮
        </Button>
        <Button size="sm" variant="tonal" loading={busy === 'capsule'} onClick={() => void exportCapsule()}>
          导出双层心智胶囊（MD+SVG+事件流）
        </Button>
        <Button size="sm" variant="text" loading={busy === 'verify'} onClick={() => void verifyReplay()}>
          校验胶囊重放完整性
        </Button>
      </div>
      {molt && (
        <Banner tone={molt.dryRun ? 'sage' : 'amber'}>
          {molt.dryRun ? '蜕皮预览：' : '已完成换季蜕皮：'}{molt.summary}
          （退役 {molt.retiredCount} 条 · 保留跨年经验 {molt.preservedPlaybookCount} 条）
        </Banner>
      )}
      {capsule && (
        <div className="me-v2-stack">
          <img
            src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(capsule.svg)}`}
            alt="六年双层心智胶囊成长弧线"
            style={{ width: '100%', maxHeight: 220, borderRadius: 12 }}
          />
          <p className="me-v2-foot">
            已生成双层归档（{capsule.replayStream.events.length} 条可重放事件 · 水位 {capsule.deletionWatermark}
            {' '}· 保留 {capsule.preservedPlaybooks.length} 条经验）。
          </p>
        </div>
      )}
      {verify && (
        <Banner tone={verify.ok ? 'sage' : 'danger'}>
          {verify.ok
            ? `重放通过：重建 ${verify.replayedFactCount} 条记录、${verify.preservedPlaybookCount} 条经验，摘要与水位安全。`
            : `重放校验未通过：${verify.errors.join('；')}`}
        </Banner>
      )}
      {error && <Banner tone="danger">{error}</Banner>}
    </SurfaceCard>
  );
}

export function DataSovereigntyPanel({ settings, onOpenSettings, renderNotionSettings, renderErasure, onNavigate }: DataSovereigntyPanelProps) {
  const params = new URLSearchParams(location.search);
  const initial = params.get('section');
  const [open, setOpen] = useState({ data: initial === 'data', models: initial === 'models', about: initial === 'about' });
  const [notionReturn] = useState(() => params.has('notion'));

  useEffect(() => {
    const sync = () => {
      const next = new URLSearchParams(location.search).get('section');
      if (next === 'data' || next === 'models' || next === 'about') setOpen(prev => ({ ...prev, [next]: true }));
    };
    window.addEventListener('popstate', sync);
    return () => window.removeEventListener('popstate', sync);
  }, []);

  return (
    <div className="me-v2-stack">
      <CareSafetyCard />
      <DataPurposeCard />
      <DataExportCard />
      <SeasonMoltCapsuleCard />
      <div className="me-v2-disclosures">
        <Disclosure open={open.models} onOpenChange={v => setOpen(p => ({ ...p, models: v }))} summary={<><strong>模型与后台整理</strong><span>配置同伴模型、任务分流与自动备课开关。</span></>}>
          <div className="me-v2-disclosure-body"><ModelBudgetPanel settings={settings} onOpenSettings={onOpenSettings} onNavigate={onNavigate} /></div>
        </Disclosure>
        <Disclosure open={open.data} onOpenChange={v => setOpen(p => ({ ...p, data: v }))} summary={<><strong>学习记录授权</strong><span>查看同伴能用哪些记录，或随时撤回教学授权。</span></>}>
          <div className="me-v2-disclosure-body"><WorkspaceAccessPanel onNavigate={onNavigate} /></div>
        </Disclosure>
        {renderNotionSettings && (
          <Disclosure defaultOpen={notionReturn} summary={<><strong>Notion 连接</strong><span>授权同伴只读你指定的 Notion 笔记。</span></>}>
            <div className="me-v2-disclosure-body">{renderNotionSettings()}</div>
          </Disclosure>
        )}
        <Disclosure summary={<><strong>上下文透明预览</strong><span>查看各界面实际会带入哪些学习记忆块与隐私拦截结果。</span></>}>
          <div className="me-v2-disclosure-body"><ContextPreviewPanel /></div>
        </Disclosure>
        <Disclosure summary={<><strong>原件删除进度</strong><span>查看已发起的永久删除请求与清理状态。</span></>}>
          <div className="me-v2-disclosure-body">
            {renderErasure ? <div className="me-v2-slot">{renderErasure()}</div> : <p className="me-v2-empty-inline">暂时无法查看原件删除请求。</p>}
          </div>
        </Disclosure>
        <Disclosure summary={<><strong>后台资料保留期</strong><span>设置空闲分析资料的保留天数。</span></>}>
          <div className="me-v2-disclosure-body"><ResearchSettings privacy /></div>
        </Disclosure>
        <Disclosure open={open.about} onOpenChange={v => setOpen(p => ({ ...p, about: v }))} summary={<><strong>版本与安全更新</strong><span>查看当前版本、检查更新与安全回退。</span></>}>
          <div className="me-v2-disclosure-body"><AboutUpdatesPanel /></div>
        </Disclosure>
      </div>
    </div>
  );
}
