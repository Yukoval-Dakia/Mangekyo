import { Icon } from '../icons';
import { ResearchSettings } from '../research';
import { forTask, taskLabels, type ModelTask } from '../model-route';
import { Button, EmptyState, SurfaceCard } from '../ui';
import type { ModelBudgetPanelProps } from './types';

function CompanionModelCard({
  settings,
  onOpenSettings,
}: {
  settings: ModelBudgetPanelProps['settings'];
  onOpenSettings: (() => void) | undefined;
}) {
  const companion = settings && forTask(settings, 'companion');
  const active = companion?.providers.find(p => p.id === companion.activeProviderId);
  return (
    <SurfaceCard as="article" tone="lowest" className="me-v2-subcard" aria-labelledby="me-v2-model">
      <div className="me-v2-card-head">
        <div>
          <h2 id="me-v2-model">同伴模型</h2>
          <p className="me-v2-card-sub">查看对话使用的模型配置，或为不同学习任务分流。</p>
        </div>
        {onOpenSettings && (
          <Button variant="filled" size="sm" icon={<Icon name="settings" />} onClick={onOpenSettings}>
            学习设置
          </Button>
        )}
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
                const name = routed ? (profile?.label || profile?.model || '未命名') : '跟随默认模型';
                return <li key={task}><span>{label}</span><strong>{name}</strong></li>;
              })}
            </ul>
          )}
          <p className="me-v2-foot">点击上方「学习设置」即可调整模型地址、密钥或任务分配。</p>
        </>
      ) : (
        <EmptyState
          compact
          title="尚未配置模型"
          description="本地复习与已保存材料可照常使用；连接模型后即可开启同伴讲解与自动备课。"
          action={onOpenSettings ? (
            <Button variant="tonal" onClick={onOpenSettings}>去配置同伴模型</Button>
          ) : undefined}
        />
      )}
    </SurfaceCard>
  );
}

export function ModelBudgetPanel({ settings, onOpenSettings }: ModelBudgetPanelProps) {
  return (
    <div className="me-v2-stack">
      <CompanionModelCard settings={settings} onOpenSettings={onOpenSettings} />
      <SurfaceCard as="article" tone="lowest" className="me-v2-subcard" aria-labelledby="me-v2-background">
        <div className="me-v2-card-head"><h2 id="me-v2-background">后台主动整理</h2></div>
        <ResearchSettings />
      </SurfaceCard>
    </div>
  );
}
