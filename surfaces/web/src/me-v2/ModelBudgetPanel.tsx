import { Fragment, type ReactNode } from 'react';
import { Icon } from '../icons';
import { forTask, taskLabels, type ModelTask } from '../model-route';
import {
  callLocalTimeText, callModelName, callOccurredAtDate, callRoutingDetails, callTaskLabel, useAiActivity,
  type AiUsageCallItem,
} from '../shell/aiActivity';
import { Button, EmptyState, SurfaceCard } from '../ui';
import type { ModelBudgetPanelProps } from './types';

function renderCallDetails(call: AiUsageCallItem): ReactNode[] {
  const parts: ReactNode[] = [
    callModelName(call) ?? '模型待确认',
    ...callRoutingDetails(call).filter((item): item is string => Boolean(item)),
  ];
  const state = call.state ?? call.status;
  if (state === 'started') parts.push('进行中');
  else if (state === 'unknown') parts.push('状态待确认');
  const occurred = callOccurredAtDate(call);
  const localTime = callLocalTimeText(call);
  if (occurred && localTime) {
    parts.push(<time key="time" dateTime={occurred.toISOString()}>{localTime}</time>);
  }
  return parts;
}

export function ModelBudgetPanel({ settings, onOpenSettings }: ModelBudgetPanelProps) {
  const activity = useAiActivity();
  const calls = activity.activity?.usage.recentCalls.slice(0, 4) ?? [];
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
                  return (
                    <li key={task}>
                      <span>{label}</span>
                      <strong>{routed ? (profile?.label || profile?.model || '未命名') : '跟随默认模型'}</strong>
                    </li>
                  );
                })}
              </ul>
            )}
            <p className="me-v2-foot">点击上方「学习设置」即可调整模型地址、密钥或任务分配。</p>
          </>
        ) : (
          <EmptyState
            compact title="尚未配置模型"
            description="本地复习与已保存材料可照常使用；连接模型后即可开启同伴讲解与自动备课。"
            action={onOpenSettings
              ? <Button variant="tonal" onClick={onOpenSettings}>去配置同伴模型</Button>
              : undefined}
          />
        )}
      </SurfaceCard>

      {calls.length > 0 && (
        <SurfaceCard as="article" tone="lowest" className="me-v2-subcard" aria-labelledby="me-v2-recent-calls">
          <h2 id="me-v2-recent-calls">最近模型调用</h2>
          <ol className="me-v2-routes" aria-label="最近模型调用，由近到远">
            {calls.map(call => {
              const details = renderCallDetails(call);
              return (
                <li key={call.id}>
                  <strong>{callTaskLabel(call)}</strong>
                  <span style={{ overflowWrap: 'anywhere' }}>
                    {details.map((part, idx) => (
                      <Fragment key={idx}>
                        {idx > 0 && ' · '}
                        {part}
                      </Fragment>
                    ))}
                  </span>
                </li>
              );
            })}
          </ol>
        </SurfaceCard>
      )}
    </div>
  );
}
