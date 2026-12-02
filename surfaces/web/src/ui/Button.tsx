import type { AnchorHTMLAttributes, ButtonHTMLAttributes, MouseEvent, ReactNode } from 'react';
import { handleInternalLinkClick } from '../shared/safe-navigation';

export type ButtonVariant = 'filled' | 'tonal' | 'outlined' | 'text' | 'danger';
export type ButtonSize = 'sm' | 'md' | 'lg';

type BaseProps = {
  variant?: ButtonVariant | undefined;
  size?: ButtonSize | undefined;
  icon?: ReactNode;
  trailingIcon?: ReactNode;
  loading?: boolean | undefined;
  className?: string | undefined;
  children?: ReactNode;
};

export type ButtonProps = BaseProps &
  (
    | ({ href?: undefined; onNavigate?: undefined } & ButtonHTMLAttributes<HTMLButtonElement>)
    | ({ href: string; onNavigate?: ((href: string) => void) | undefined; disabled?: boolean | undefined } &
        Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'href'>)
  );

const cls = (v: ButtonVariant, s: ButtonSize, extra?: string, iconOnly?: boolean) =>
  ['m3-btn', `m3-btn--${v}`, s !== 'md' ? `m3-btn--${s}` : '', iconOnly ? 'm3-btn--icon' : '', extra ?? '']
    .filter(Boolean)
    .join(' ');

export function Button(props: ButtonProps) {
  const { variant = 'filled', size = 'md', icon, trailingIcon, loading, className, children, ...rest } = props;
  const body = (
    <>
      {loading ? <span className="m3-breathe" aria-hidden="true" /> : icon}
      {children}
      {trailingIcon}
    </>
  );
  if (props.href !== undefined) {
    const { href, onNavigate, onClick, disabled, ...aRest } = rest as AnchorHTMLAttributes<HTMLAnchorElement> & {
      href: string; onNavigate?: (href: string) => void; disabled?: boolean;
    };
    return (
      <a
        {...aRest}
        href={href}
        className={cls(variant, size, className)}
        aria-disabled={disabled || loading || undefined}
        onClick={(e: MouseEvent<HTMLAnchorElement>) => {
          if (disabled || loading) { e.preventDefault(); return; }
          onClick?.(e);
          if (!e.defaultPrevented && onNavigate) handleInternalLinkClick(e, href, onNavigate, false);
        }}
      >{body}</a>
    );
  }
  const { type = 'button', disabled, ...bRest } = rest as ButtonHTMLAttributes<HTMLButtonElement>;
  return (
    <button {...bRest} type={type} className={cls(variant, size, className)} disabled={disabled || loading} aria-busy={loading || undefined}>
      {body}
    </button>
  );
}

export interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  label: string;
  variant?: ButtonVariant | undefined;
  size?: ButtonSize | undefined;
  children: ReactNode;
}

export function IconButton({ label, variant = 'text', size = 'md', className, type = 'button', children, ...rest }: IconButtonProps) {
  return (
    <button {...rest} type={type} aria-label={label} title={rest.title ?? label} className={cls(variant, size, className, true)}>
      {children}
    </button>
  );
}

export function SplitButton({ primary, secondary, className }: { primary: ReactNode; secondary: ReactNode; className?: string | undefined }) {
  return <div className={className ? `m3-split ${className}` : 'm3-split'}>{primary}{secondary}</div>;
}
