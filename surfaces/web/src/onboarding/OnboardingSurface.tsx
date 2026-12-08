import { useState } from 'react';
import {
  ApiError,
  cancelDurableJob,
  requestId,
  startDurableJob,
  subscribeDurableJobEvents,
  undoOnboarding,
  type DurableJobRecord,
  type OnboardingRunResult,
} from '../api';
import { Banner, Button, DurableJobProgressBar, SurfaceCard } from '../ui';

export type OnboardingSurfaceProps = {
  onNavigate?: (href: string) => void;
  onOpenSettings?: (() => void) | undefined;
  onApplied?: (() => void) | undefined;
};

export function OnboardingSurface({ onNavigate, onOpenSettings, onApplied }: OnboardingSurfaceProps) {
  const [profileText, setProfileText] = useState('');
  const [job, setJob] = useState<DurableJobRecord<OnboardingRunResult> | null>(null);
  const [result, setResult] = useState<OnboardingRunResult | null>(null);
  const [error, setError] = useState<{ message: string; nextSettings?: boolean } | null>(null);
  const [undone, setUndone] = useState(false);

  const run = async (mode: 'llm' | 'offline_manual') => {
    setError(null);
    setUndone(false);
    setResult(null);
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
    try {
      const started = await startDurableJob<OnboardingRunResult>('onboarding', requestId(), { profileText, timeZone, mode });
      setJob(started);
      const out =
        started.status === 'done' && started.result
          ? started.result
          : await subscribeDurableJobEvents<OnboardingRunResult>(started.id, ev => {
              if (ev.event === 'stage' && ev.data && typeof ev.data === 'object')
                setJob(prev => (prev ? { ...prev, stage: String((ev.data as { stage?: string }).stage ?? '') } : prev));
            });
      setJob(prev => (prev ? { ...prev, status: 'done', stage: 'done' } : prev));
      setResult(out);
      onApplied?.();
    } catch (e) {
      const msg = e instanceof Error ? e.message : '建档失败，请重试。';
      setError({ message: msg, nextSettings: e instanceof ApiError && (e.status === 503 || e.next === 'settings') });
      setJob(prev => (prev ? { ...prev, status: 'failed', error: { code: 'failed', message: msg, status: 500 } } : null));
    }
  };

  const handleUndo = async () => {
    if (!result) return;
    try {
      await undoOnboarding(result.undoToken);
      setUndone(true);
      setResult(null);
      onApplied?.();
    } catch (e) {
      setError({ message: e instanceof Error ? e.message : '撤回失败。' });
    }
  };

  return (
    <SurfaceCard tone="lowest" pad="comfortable">
      <h2>学习档案快速建档</h2>
      <p style={{ marginTop: 6, color: 'var(--on-surface-variant)' }}>写下你的学段、学科、目标或近期考试节点；提交后直接落库并支持 10 秒内一键撤回。</p>
      <label className="field">
        <span className="visually-hidden">学习档案描述</span>
        <textarea
          aria-label="学习档案描述"
          rows={4}
          style={{ resize: 'vertical' }}
          value={profileText}
          onChange={e => setProfileText(e.target.value)}
          placeholder="例如：高二下冲刺期中，主攻物理力学和化学平衡，每天学习 60 分钟。"
        />
      </label>
      <div style={{ display: 'flex', gap: 8, marginTop: 12, flexWrap: 'wrap' }}>
        <Button variant="filled" disabled={job?.status === 'running' || profileText.trim().length < 2} onClick={() => void run('llm')}>
          智能建档
        </Button>
        <Button
          variant="tonal"
          disabled={job?.status === 'running' || profileText.trim().length < 2}
          onClick={() => void run('offline_manual')}
        >
          离线快速建档
        </Button>
      </div>
      {job && (
        <DurableJobProgressBar
          job={job}
          label="学习建档"
          {...(job.status === 'running' ? { onCancel: () => void cancelDurableJob(job.id) } : {})}
          onRetry={() => void run('llm')}
        />
      )}
      {error && (
        <Banner
          tone="amber"
          action={
            <>
              {error.nextSettings && onOpenSettings && (
                <Button variant="tonal" size="sm" onClick={onOpenSettings}>
                  打开设置
                </Button>
              )}
              <Button variant="text" size="sm" onClick={() => void run('offline_manual')}>
                改用离线建档
              </Button>
            </>
          }
        >
          {error.message}
        </Banner>
      )}
      {undone && <Banner tone="info">已撤回刚才的初始化内容。</Banner>}
      {result && (
        <Banner
          tone="sage"
          action={
            <>
              <Button variant="text" size="sm" onClick={() => void handleUndo()}>
                10 秒内撤回
              </Button>
              <Button variant="tonal" size="sm" onClick={() => onNavigate?.('/today')}>
                去今天
              </Button>
            </>
          }
        >
          已建档：{result.applied.conceptCount} 个概念、{result.applied.questionCount} 道起步摸底题。{result.honestyNote}
        </Banner>
      )}
    </SurfaceCard>
  );
}
