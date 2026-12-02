import type { ReactNode } from 'react';
import { handleInternalLinkClick } from '../shared/safe-navigation';

export interface ConnectedOption<T extends string = string> {
  readonly value: T;
  readonly label: string;
  readonly icon?: ReactNode;
  readonly badge?: number | string | undefined;
  readonly disabled?: boolean | undefined;
  readonly href?: string | undefined;
}

export function ConnectedGroup<T extends string>({
  options, value, onChange, onNavigate, role = 'radiogroup', size = 'md', fill = false, ariaLabel, className,
}: {
  options: readonly ConnectedOption<T>[];
  value: T;
  onChange?: ((next: T) => void) | undefined;
  onNavigate?: ((href: string) => void) | undefined;
  role?: 'tablist' | 'radiogroup' | 'group' | undefined;
  size?: 'sm' | 'md' | undefined;
  fill?: boolean | undefined;
  ariaLabel: string;
  className?: string | undefined;
}) {
  const classes = ['m3-connected-group', size === 'sm' ? 'm3-connected-group--sm' : '', fill ? 'm3-connected-group--fill' : '', className ?? ''].filter(Boolean).join(' ');
  const itemRole = role === 'tablist' ? 'tab' : role === 'radiogroup' ? 'radio' : undefined;
  return (
    <div className={classes} role={role} aria-label={ariaLabel}>
      {options.map((opt) => {
        const active = opt.value === value;
        const stateProps = role === 'tablist' ? { 'aria-selected': active } : role === 'radiogroup' ? { 'aria-checked': active } : { 'aria-pressed': active };
        const body = (
          <>
            {opt.icon}
            <span>{opt.label}</span>
            {opt.badge !== undefined && opt.badge !== '' && <span className="m3-connected-badge">{opt.badge}</span>}
          </>
        );
        if (opt.href) {
          return (
            <a
              key={opt.value}
              className="m3-connected-item"
              href={opt.href}
              aria-current={active ? 'page' : undefined}
              onClick={(e) => {
                if (opt.disabled) { e.preventDefault(); return; }
                if (onNavigate) handleInternalLinkClick(e, opt.href!, onNavigate, false);
                onChange?.(opt.value);
              }}
            >{body}</a>
          );
        }
        return (
          <button key={opt.value} type="button" role={itemRole} disabled={opt.disabled} className="m3-connected-item" {...stateProps} onClick={() => !opt.disabled && !active && onChange?.(opt.value)}>
            {body}
          </button>
        );
      })}
    </div>
  );
}
