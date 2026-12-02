import type { ReactNode } from 'react';
import { handleInternalLinkClick } from '../shared/safe-navigation';

export type ChipTone = 'neutral' | 'sage' | 'amber' | 'danger' | 'info';

export function Chip({
  tone = 'neutral', selected, href, onNavigate, onClick, icon, className, children,
}: {
  tone?: ChipTone | undefined;
  selected?: boolean | undefined;
  href?: string | undefined;
  onNavigate?: ((href: string) => void) | undefined;
  onClick?: (() => void) | undefined;
  icon?: ReactNode;
  className?: string | undefined;
  children: ReactNode;
}) {
  const classes = ['m3-chip', href || onClick ? 'm3-chip--interactive' : '', className ?? ''].filter(Boolean).join(' ');
  const toneAttr = tone === 'neutral' ? undefined : tone;
  if (href) {
    return (
      <a className={classes} data-tone={toneAttr} href={href} onClick={(e) => { if (onNavigate) handleInternalLinkClick(e, href, onNavigate, false); onClick?.(); }}>
        {icon}{children}
      </a>
    );
  }
  if (onClick) {
    return <button type="button" className={classes} data-tone={toneAttr} aria-pressed={selected} onClick={onClick}>{icon}{children}</button>;
  }
  return <span className={classes} data-tone={toneAttr}>{icon}{children}</span>;
}

export function CiteBadge({
  label, href, onNavigate, onClick,
}: {
  label: string; href?: string | undefined; onNavigate?: ((href: string) => void) | undefined; onClick?: (() => void) | undefined;
}) {
  if (href) {
    return (
      <a className="m3-cite" href={href} onClick={(e) => { if (onNavigate) handleInternalLinkClick(e, href, onNavigate, false); onClick?.(); }}>
        {label}
      </a>
    );
  }
  return <button type="button" className="m3-cite" onClick={onClick}>{label}</button>;
}
