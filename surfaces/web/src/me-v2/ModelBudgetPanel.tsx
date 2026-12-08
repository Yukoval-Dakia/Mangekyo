import { useState } from 'react';
import { api, ApiError } from '../api';
import { Icon } from '../icons';
import { forTask, taskLabels, type ModelTask } from '../model-route';
import { ResearchSettings } from '../research';
import { callModelName, callRoutingDetails, type AiActivity } from '../shell/aiActivity';
import { Banner, Button, Chip, Disclosure, EmptyState, SurfaceCard } from '../ui';
import { useResource } from '../workspace';
import { FacultyDeskCard } from './FacultyDeskCard';
import type { ModelBudgetPanelProps } from './types';

type TestDriveRun = { providerId: string; label: string; model: string; reply: string; latencyMs: number; ok: boolean; error?: string };
type TestDriveResult = { prompt: string; contextDigest: string; runs: readonly TestDriveRun[] };
type ShadowReplayResult = {
  activePriorBundle: 'shipped' | 'builtin'; targetMethod: string; baselineMethod: string;
  liveMasteryUntouched: boolean; comparison?: { verdict?: string; shadow?: { eligible?: number } } | null;
};

function ModelLabCard({ settings }: Pick<ModelBudgetPanelProps, 'settings'>) {
  const providers = settings?.providers ?? [];
  const [providerAId, setProviderAId] = useState(() => providers[0]?.id ?? settings?.activeProviderId ?? '');
  const [providerBId, setProviderBId] = useState(() => providers[1]?.id ?? providers[0]?.id ?? settings?.activeProviderId ?? '');
  const [prompt, setPrompt] = useState('用两句话总结我目前最值得坚持的学习方法。');
  const [priorBundle, setPriorBundle] = useState<'shipped' | 'builtin'>('shipped');
  const [busy, setBusy] = useState('');
  const [drive, setDrive] = useState<TestDriveResult | null>(null);
  const [shadow, setShadow] = useState<ShadowReplayResult | null>(null);
  const [error, setError] = useState('');

  async function runTestDrive() {
    if (busy) return;
    const aId = providerAId || providers[0]?.id || settings?.activeProviderId || '';
    const bId = providerBId || providers[1]?.id || aId;
    setBusy('drive');
    setError('');
    try {
      setDrive(await api<TestDriveResult>('/sovereignty/model-test-drive', {
        method: 'POST', body: { prompt: prompt.trim(), providerAId: aId, providerBId: bId },
      }));
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : '双模型同上下文试驾未能完成。');
    } finally { setBusy(''); }
  }

  async function runShadowReplay() {
    if (busy) return;
    setBusy('shadow');
    setError('');
    try {
      setShadow(await api<ShadowReplayResult>('/sovereignty/cognition-shadow', {
        method: 'POST', body: { priorBundle, method: 'cognition@6.1' },
      }));
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : '认知影子重放未能完成。');
    } finally { setBusy(''); }
  }

  return (
    <SurfaceCard as="article" tone="lowest" className="me-v2-subcard" aria-labelledby="me-v2-model-lab">
      <Disclosure
        summary={
          <>
            <strong id="me-v2-model-lab">双模型同上下文试驾与认知影子重放</strong>
            <span>零写入对比两位模型回答，并在影子通道检验认知先验切换。</span>
          </>
        }
      >
        <div className="me-v2-disclosure-body me-v2-stack">
          <div className="me-v2-context-controls">
            <label className="field">
              <span>模型 A</span>
              <select value={providerAId} onChange={e => setProviderAId(e.currentTarget.value)}>
                {providers.map(p => <option key={p.id} value={p.id}>{p.label || p.model}</option>)}
              </select>
            </label>
            <label className="field">
              <span>模型 B</span>
              <select value={providerBId} onChange={e => setProviderBId(e.currentTarget.value)}>
                {providers.map(p => <option key={p.id} value={p.id}>{p.label || p.model}</option>)}
              </select>
            </label>
          </div>
          <label className="field">
            <span>试驾提问（共享同一份只读学习上下文，不写入任何学习记录）</span>
            <input value={prompt} onChange={e => setPrompt(e.currentTarget.value)} />
          </label>
          <div className="me-v2-goal-actions">
            <Button
              size="sm" variant="filled" loading={busy === 'drive'} disabled={!providers.length}
              onClick={() => void runTestDrive()}
            >
              开始双模型无风险试驾
            </Button>
            <select
              value={priorBundle} aria-label="认知先验包"
              onChange={e => setPriorBundle(e.currentTarget.value === 'builtin' ? 'builtin' : 'shipped')}
            >
              <option value="shipped">shipped 实证先验包</option>
              <option value="builtin">builtin 内置先验包</option>
            </select>
            <Button size="sm" variant="tonal" loading={busy === 'shadow'} onClick={() => void runShadowReplay()}>
              运行认知影子重放（cognition@6.1 vs @6）
            </Button>
          </div>
          {drive && (
            <div className="me-v2-stack">
              <p className="me-v2-foot">共享上下文摘要指纹：{drive.contextDigest.slice(0, 12)}（零数据库写入）</p>
              <ul className="me-v2-routes">
                {drive.runs.map(r => (
                  <li key={r.providerId}>
                    <strong>{r.label} · {r.model}（{r.latencyMs}ms）</strong>
                    <span>{r.ok ? r.reply.slice(0, 180) : `调用失败：${r.error ?? '未知错误'}`}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {shadow && (
            <Banner tone="sage">
              影子通道已校验 {shadow.targetMethod} 对照 {shadow.baselineMethod} · 先验包{' '}
              <Chip tone="neutral">{shadow.activePriorBundle}</Chip> · 线上掌握度零改动
              （{shadow.comparison?.verdict ?? '等待更多独立后测样本'}）。
            </Banner>
          )}
          {error && <Banner tone="danger">{error}</Banner>}
        </div>
      </Disclosure>
    </SurfaceCard>
  );
}

export function ModelBudgetPanel({ settings, onOpenSettings }: ModelBudgetPanelProps) {
  const activity = useResource<AiActivity>('/ai/activity');
  const calls = activity.data?.usage.recentCalls.filter(call => call.cacheHitRate != null || call.fallbackHop != null).slice(0, 4);
  const companion = settings && forTask(settings, 'companion');
  const active = companion?.providers.find(p => p.id === companion.activeProviderId);

  return (
    <div className="me-v2-stack">
      <SurfaceCard as="article" tone="lowest" className="me-v2-subcard" aria-labelledby="me-v2-model">
        <div className="me-v2-card-head">
          <div>
            <h2 id="me-v2-model">同伴模型</h2>
            <p className="me-v2-card-sub">查看对话使用的模型配置，或为不同学习任务分流。</p>
          </div>
          {onOpenSettings && <Button variant="filled" size="sm" icon={<Icon name="settings" />} onClick={onOpenSettings}>学习设置</Button>}
        </div>
        {settings ? (
          <>
            <p className="me-v2-copy">
              当前默认 <strong>{active?.label || active?.model || '未命名配置'}</strong>
              {active?.model && active?.label && active.label !== active.model ? ` · ${active.model}` : ''}
            </p>
            {settings.routes && Object.keys(settings.routes).length > 0 && (
              <ul className="me-v2-routes">
                {(Object.entries(taskLabels) as [ModelTask, string][]).map(([task, label]) => {
                  const routed = settings.routes?.[task];
                  const profile = routed ? settings.providers.find(p => p.id === routed) : undefined;
                  return <li key={task}><span>{label}</span><strong>{routed ? (profile?.label || profile?.model || '未命名') : '跟随默认模型'}</strong></li>;
                })}
              </ul>
            )}
            <p className="me-v2-foot">点击上方「学习设置」即可调整模型地址、密钥或任务分配。</p>
          </>
        ) : (
          <EmptyState
            compact title="尚未配置模型"
            description="本地复习与已保存材料可照常使用；连接模型后即可开启同伴讲解与自动备课。"
            action={onOpenSettings ? <Button variant="tonal" onClick={onOpenSettings}>去配置同伴模型</Button> : undefined}
          />
        )}
      </SurfaceCard>

      {!!calls?.length && (
        <SurfaceCard as="article" tone="lowest" className="me-v2-subcard">
          <h2>最近模型调用</h2>
          <ul className="me-v2-routes">
            {calls.map(call => (
              <li key={call.id}><strong>{callModelName(call) ?? '模型待确认'}</strong><span>{callRoutingDetails(call).filter(Boolean).join(' · ')}</span></li>
            ))}
          </ul>
        </SurfaceCard>
      )}
      <FacultyDeskCard />
      <ModelLabCard settings={settings} />
      <SurfaceCard as="article" tone="lowest" className="me-v2-subcard" aria-labelledby="me-v2-background">
        <div className="me-v2-card-head"><h2 id="me-v2-background">后台主动整理</h2></div>
        <ResearchSettings />
      </SurfaceCard>
    </div>
  );
}
