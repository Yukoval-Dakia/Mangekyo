import { useEffect, useRef, type ReactNode } from 'react';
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
  options, value, onChange, onNavigate, role = 'radiogroup', size = 'md', fill = false, ariaLabel, ariaDescribedBy, className, roving = false,
}: {
  options: readonly ConnectedOption<T>[];
  value: T;
  onChange?: ((next: T) => void) | undefined;
  onNavigate?: ((href: string) => void) | undefined;
  role?: 'tablist' | 'radiogroup' | 'group' | undefined;
  size?: 'sm' | 'md' | undefined;
  roving?: boolean;
  fill?: boolean | undefined;
  ariaLabel: string;
  ariaDescribedBy?: string;
  className?: string | undefined;
}) {
  const group = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const row = group.current;
    if (!roving || !row || row.scrollWidth <= row.clientWidth) return;
    row.querySelector('[aria-checked=true]')?.scrollIntoView?.({ inline: 'center', block: 'nearest' });
  }, [roving, value, options.length]);
  const classes = ['m3-connected-group', size === 'sm' ? 'm3-connected-group--sm' : '', fill ? 'm3-connected-group--fill' : '', className ?? ''].filter(Boolean).join(' ');
  const itemRole = role === 'tablist' ? 'tab' : role === 'radiogroup' ? 'radio' : undefined;
  return (
    <div ref={group} className={classes} role={role} aria-label={ariaLabel} aria-describedby={ariaDescribedBy}
      onKeyDown={roving ? e => {
        const step = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0;
        if (!step || !(e.target instanceof HTMLButtonElement)) return;
        e.preventDefault();
        const buttons = [...e.currentTarget.querySelectorAll('button')].filter(button => !button.disabled);
        const next = buttons[(buttons.indexOf(e.target) + step + buttons.length) % buttons.length];
        next?.focus();
        next?.click();
      } : undefined}>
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
          <button key={opt.value} type="button" role={itemRole} disabled={opt.disabled} className="m3-connected-item"
            {...stateProps} tabIndex={roving && !active ? -1 : undefined}
            onClick={() => !opt.disabled && !active && onChange?.(opt.value)}>
            {body}
          </button>
        );
      })}
    </div>
  );
}
