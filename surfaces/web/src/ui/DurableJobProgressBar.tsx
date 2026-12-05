import type { DurableJobRecord } from '../api';
import { Button } from './Button';

export interface DurableJobProgressBarProps {
  job: Pick<DurableJobRecord, 'status' | 'stage' | 'error'> | null;
  stageLabels?: Record<string, string>;
  label?: string;
  progress?: number;
  backgroundHint?: string | false;
  compact?: boolean;
  onCancel?: () => void;
  onRetry?: () => void;
  onContinueInBackground?: () => void;
  className?: string;
}

const DEFAULT_STAGES: Record<string, string> = {
  queued: '排队中…',
  connect: '正在准备上下文…',
  thinking: '正在推演…',
  writing: '正在写入记录…',
  verify: '正在核验结果…',
  done: '已完成',
};

export function DurableJobProgressBar({
  job, stageLabels, label, progress, backgroundHint, compact = false, onCancel, onRetry, onContinueInBackground, className,
}: DurableJobProgressBarProps) {
  if (!job) return null;
  const labels = stageLabels ? { ...DEFAULT_STAGES, ...stageLabels } : DEFAULT_STAGES;
  const stageText = job.stage ? (labels[job.stage] ?? job.stage) : undefined;
  const status = job.status;
  const tone = status === 'failed' ? 'danger' : status === 'done' ? 'sage' : status === 'cancelled' ? 'muted' : 'active';
  const headline =
    status === 'done'
      ? (label ? `${label}已完成` : '任务已完成')
      : status === 'failed'
        ? (job.error?.message || '任务执行失败，请重试')
        : status === 'cancelled'
          ? '任务已取消'
          : (stageText || label || '正在处理…');
  const clamped = typeof progress === 'number' && Number.isFinite(progress) ? Math.max(0, Math.min(100, Math.round(progress))) : undefined;
  const percent = status === 'done' ? 100 : status === 'running' ? clamped : 0;
  const hint = status === 'running' && !compact && backgroundHint !== false
    ? (backgroundHint ?? '离开页面或断线也不会中断，后台会继续完成')
    : null;

  return (
    <div
      className={['m3-job-progress', compact ? 'm3-job-progress--compact' : '', className ?? ''].filter(Boolean).join(' ')}
      data-tone={tone}
      role="status"
      aria-live="polite"
    >
      <div className="m3-job-progress-head">
        <div className="m3-job-progress-copy">
          <span className="m3-job-progress-label">{headline}</span>
          {hint && <span className="m3-job-progress-hint">{hint}</span>}
        </div>
        <div className="m3-job-progress-actions">
          {status === 'running' && onContinueInBackground && (
            <Button variant="tonal" size="sm" onClick={onContinueInBackground}>后台继续</Button>
          )}
          {status === 'running' && onCancel && (
            <Button variant="text" size="sm" onClick={onCancel}>取消</Button>
          )}
          {(status === 'failed' || status === 'cancelled') && onRetry && (
            <Button variant="tonal" size="sm" onClick={onRetry}>重试</Button>
          )}
        </div>
      </div>
      <div
        className="m3-job-progress-track"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
      >
        <div
          className={[
            'm3-job-progress-fill',
            status === 'running' && percent === undefined ? 'm3-job-progress-fill--indeterminate' : '',
          ].filter(Boolean).join(' ')}
          style={percent !== undefined ? { transform: `scaleX(${percent / 100})` } : undefined}
        />
      </div>
    </div>
  );
}
