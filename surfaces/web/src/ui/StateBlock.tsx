import type { ReactNode } from 'react';
import { Icon } from '../icons';

export function EmptyState({
  icon, title, description, action, compact = false, className,
}: {
  icon?: ReactNode; title: string; description?: ReactNode; action?: ReactNode; compact?: boolean | undefined; className?: string | undefined;
}) {
  return (
    <div className={['m3-state', compact ? 'm3-state--compact' : '', className ?? ''].filter(Boolean).join(' ')}>
      {icon}
      <strong className="m3-state-title">{title}</strong>
      {description && <p className="m3-state-desc">{description}</p>}
      {action}
    </div>
  );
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
