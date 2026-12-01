import { useId, useState, type ReactNode } from 'react';
import { Icon } from '../icons';

export function Disclosure({
  summary,
  children,
  variant = 'list-row',
  className,
  id,
  open,
  defaultOpen,
  onOpenChange,
  triggerClassName,
  triggerLabel,
}: {
  summary: ReactNode;
  children: ReactNode;
  variant?: 'list-row' | 'card' | 'inline';
  className?: string;
  id?: string;
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  triggerClassName?: string;
  triggerLabel?: string;
}) {
  const reactId = useId().replace(/:/g, '');
  const panelId = `m3e-disc-${reactId}`;
  const triggerId = `${panelId}-trigger`;
  const controlled = open !== undefined;
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen === true);
  const isOpen = controlled ? open === true : uncontrolledOpen;
  function toggle() {
    const next = !isOpen;
    if (!controlled) setUncontrolledOpen(next);
    onOpenChange?.(next);
  }
  return (
    <div
      className={['m3e-disclosure', `m3e-disclosure--${variant}`, className ?? ''].filter(Boolean).join(' ')}
      data-open={isOpen || undefined}
      {...(id ? { id } : {})}
    >
      <button
        type="button"
        className={triggerClassName ? `m3e-disclosure-trigger ${triggerClassName}` : 'm3e-disclosure-trigger'}
        id={triggerId}
        aria-label={triggerLabel}
        aria-expanded={isOpen}
        aria-controls={panelId}
        onClick={toggle}
      >
        <span className="m3e-disclosure-label">{summary}</span>
        <span className="m3e-disclosure-chevron" aria-hidden="true">
          <Icon name="chevron-down" />
        </span>
      </button>
      <div
        id={panelId}
        role="region"
        aria-labelledby={triggerId}
        className="m3e-collapse"
        data-open={isOpen}
        inert={!isOpen}
      >
        <div className="m3e-collapse-inner">
          {variant === 'card' ? <div className="m3e-disclosure-body">{children}</div> : children}
        </div>
      </div>
    </div>
  );
}
