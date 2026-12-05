import type { ReactNode } from 'react';
import { Icon } from '../icons';

export interface CalmEmptyCardProps {
  icon?: ReactNode;
  title: string;
  description?: ReactNode;
  action?: ReactNode;
  offlineAction?: ReactNode;
  compact?: boolean | undefined;
  className?: string | undefined;
}

export function CalmEmptyCard({
  icon, title, description, action, offlineAction, compact = false, className,
}: CalmEmptyCardProps) {
  const classes = ['m3-state', 'm3-calm-empty', compact ? 'm3-state--compact' : '', className ?? ''].filter(Boolean).join(' ');
  return (
    <div className={classes}>
      {icon}
      <strong className="m3-state-title">{title}</strong>
      {description && <p className="m3-state-desc">{description}</p>}
      {(action || offlineAction) && (
        <div className="m3-state-actions">
          {action}
          {offlineAction}
        </div>
      )}
    </div>
  );
}

export function EmptyState({
  icon, title, description, action, compact = false, className,
}: {
  icon?: ReactNode; title: string; description?: ReactNode; action?: ReactNode; compact?: boolean | undefined; className?: string | undefined;
}) {
  return <CalmEmptyCard icon={icon} title={title} description={description} action={action} compact={compact} className={className} />;
}

export function Banner({
  tone = 'info', action, onDismiss, className, children,
}: {
  tone?: 'info' | 'sage' | 'amber' | 'danger' | undefined;
  action?: ReactNode;
  onDismiss?: (() => void) | undefined;
  className?: string | undefined;
  children: ReactNode;
}) {
  return (
    <div className={className ? `m3-banner ${className}` : 'm3-banner'} data-tone={tone} role={tone === 'danger' ? 'alert' : 'status'}>
      <div className="m3-banner-body">{children}</div>
      {(action || onDismiss) && (
        <div className="m3-banner-actions">
          {action}
          {onDismiss && (
            <button type="button" className="m3-btn m3-btn--text m3-btn--icon m3-btn--sm" aria-label="收起提示" onClick={onDismiss}>
              <Icon name="close" />
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function LoadingIndicator({
  label = '正在加载…', inline = false, className,
}: {
  label?: string | undefined; inline?: boolean | undefined; className?: string | undefined;
}) {
  return (
    <span className={['m3-loader', inline ? 'm3-loader--inline' : '', className ?? ''].filter(Boolean).join(' ')} role="status" aria-live="polite">
      <span className="m3-loader-well" aria-hidden="true"><span className="m3-loader-shape" /></span>
      {label && <span>{label}</span>}
    </span>
  );
}
