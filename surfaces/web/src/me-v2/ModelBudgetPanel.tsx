import { Icon } from '../icons';
import { ResearchSettings } from '../research';
import { forTask } from '../model-route';
import { taskLabels, type ModelTask } from '../model-route';
import { DecisionTraceCard } from './DecisionTraceCard';
import type { ModelBudgetPanelProps } from './types';

function CompanionModelCard({ settings, onOpenSettings }: { settings: ModelBudgetPanelProps['settings']; onOpenSettings: (() => void) | undefined }) {
  const companion = settings && forTask(settings, 'companion');
  const active = companion?.providers.find(p => p.id === companion.activeProviderId);
  return (
    <article className="me-v2-card" aria-labelledby="me-v2-model">
      <div className="me-v2-card-head">
        <div>
          <h3 id="me-v2-model">同伴模型</h3>
          <p className="me-v2-card-sub">查看对话使用的配置，或为不同任务选择模型。</p>
        </div>
        {onOpenSettings && (
          <button type="button" className="me-v2-pill-button" onClick={onOpenSettings}>
            <Icon name="settings" /> 学习设置
          </button>
        )}
      </div>
      {settings ? (
        <>
          <p className="me-v2-copy">
            对话配置 <strong>{active?.label || active?.model || '未命名配置'}</strong>
            {active?.model && ` · ${active.model}`}
          </p>
          {settings.routes && Object.keys(settings.routes).length > 0 && (
            <ul className="me-v2-routes">
              {(Object.entries(taskLabels) as [ModelTask, string][]).map(([task, label]) => {
                const routed = settings.routes?.[task];
                const name = routed
                  ? (settings.providers.find(p => p.id === routed)?.label || settings.providers.find(p => p.id === routed)?.model || '未命名')
                  : '跟随当前模型';
                return <li key={task}><span>{label}</span><strong>{name}</strong></li>;
              })}
            </ul>
          )}
          <p className="me-v2-foot">修改模型、密钥、按用途分配与 MCP 服务，请学习设置。</p>
        </>
      ) : (
        <div className="me-v2-empty">
          <h3>尚未配置模型</h3>
          <p>本地离线、基础复习与已保存材料仍可照常使用。配置同伴模型后，对话与备课体验会更完整。</p>
          {onOpenSettings && (
            <button type="button" className="me-v2-tonal" onClick={onOpenSettings}>
              去配置同伴模型
            </button>
          )}
        </div>
      )}
    </article>
  );
}

export function ModelBudgetPanel({
  settings,
  onOpenSettings,
  decisionTraces,
  onNavigate,
}: ModelBudgetPanelProps) {
  return (
    <div className="me-v2-stack">
      <CompanionModelCard settings={settings} onOpenSettings={onOpenSettings} />
      <article className="me-v2-card" aria-labelledby="me-v2-budget">
        <div className="me-v2-card-head"><h2 id="me-v2-budget">后台教研</h2></div>
        <ResearchSettings />
      </article>
      <DecisionTraceCard decisionTraces={decisionTraces} onNavigate={onNavigate} />
    </div>
  );
}
