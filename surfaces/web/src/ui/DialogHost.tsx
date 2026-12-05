import { useEffect, useId, useRef, type ReactNode } from 'react';
import { Icon } from '../icons';
import { ErrorBoundary } from './ErrorBoundary';
import { isImeComposing } from './ime';

export type DialogHostVariant = 'modal' | 'side' | 'bottom';

export interface DialogHostProps {
  open: boolean;
  onClose: () => void;
  variant?: DialogHostVariant | undefined;
  title: ReactNode;
  subtitle?: ReactNode;
  headerActions?: ReactNode;
  stickySubbar?: ReactNode;
  footer?: ReactNode;
  mobileMode?: 'fullscreen' | 'bottom-sheet' | undefined;
  showScrim?: boolean | undefined;
  dismissible?: boolean | undefined;
  ariaLabel?: string | undefined;
  className?: string | undefined;
  children: ReactNode;
}

const FOCUSABLE = 'button:not([disabled]),[href],input:not([disabled]),textarea:not([disabled]),select:not([disabled])';

export function DialogHost({
  open, onClose, variant = 'modal', title, subtitle, headerActions, stickySubbar, footer,
  mobileMode = 'fullscreen', showScrim = true, dismissible = true, ariaLabel, className, children,
}: DialogHostProps) {
  const headingId = useId();
  const asideRef = useRef<HTMLElement | null>(null);
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const prevFocus = useRef<HTMLElement | null>(null);
  const ime = useRef({ composing: false, endedAt: 0 });
  const isSide = variant === 'side';

  useEffect(() => {
    if (!isSide) {
      const el = dialogRef.current;
      if (el && open && !el.open) el.showModal();
      else if (el && !open && el.open) el.close();
      return;
    }
    if (!open) {
      prevFocus.current?.focus();
      prevFocus.current = null;
      return;
    }
    prevFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const raf = requestAnimationFrame(() => asideRef.current?.querySelector<HTMLElement>(FOCUSABLE)?.focus());
    const onKey = (e: KeyboardEvent) => {
      if (!isImeComposing(e) && dismissible && e.key === 'Escape' && !e.defaultPrevented) {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => { cancelAnimationFrame(raf); window.removeEventListener('keydown', onKey); };
  }, [isSide, open, dismissible, onClose]);

  const content = (
    <>
      <header className="m3-sheet-header">
        <div className="m3-sheet-title">
          <h2 id={headingId}>{title}</h2>
          {subtitle && <div className="m3-sheet-subtitle">{subtitle}</div>}
        </div>
        <div className="m3-sheet-actions">
          {headerActions}
          <button type="button" className="m3-btn m3-btn--text m3-btn--icon" aria-label="关闭" disabled={!dismissible} onClick={() => dismissible && onClose()}>
            <Icon name="close" />
          </button>
        </div>
      </header>
      {stickySubbar && <div className="m3-sheet-subbar">{stickySubbar}</div>}
      <div className="m3-sheet-body"><ErrorBoundary scope="drawer" resetKey={open ? 'open' : 'closed'}>{children}</ErrorBoundary></div>
      {footer && <footer className="m3-sheet-footer">{footer}</footer>}
    </>
  );

  if (isSide) {
    const cls = ['m3-sheet', mobileMode === 'bottom-sheet' ? 'm3-sheet--bottom' : '', className ?? ''].filter(Boolean).join(' ');
    return (
      <>
        {showScrim && <div className="m3-scrim" data-open={open} onClick={() => dismissible && onClose()} aria-hidden="true" />}
        <aside ref={asideRef} className={cls} data-open={open} aria-label={ariaLabel} aria-labelledby={ariaLabel ? undefined : headingId} aria-hidden={!open} inert={!open}>
          {content}
        </aside>
      </>
    );
  }

  const inIme = () => ime.current.composing || performance.now() - ime.current.endedAt < 120;
  const cls = ['m3-dialog', variant === 'bottom' ? 'm3-dialog--bottom' : '', className ?? ''].filter(Boolean).join(' ');
  return (
    <dialog
      ref={dialogRef}
      className={cls}
      data-variant={variant}
      aria-label={ariaLabel}
      aria-labelledby={ariaLabel ? undefined : headingId}
      onCompositionStart={() => { ime.current.composing = true; }}
      onCompositionEnd={() => { ime.current = { composing: false, endedAt: performance.now() }; }}
      onKeyDown={e => {
        if ((e.key === 'Escape' || e.code === 'Escape') && (isImeComposing(e) || inIme() || !dismissible)) {
          e.preventDefault();
          e.stopPropagation();
        }
      }}
      onCancel={e => { e.preventDefault(); if (dismissible && !inIme()) onClose(); }}
      onClick={e => { if (dismissible && e.target === dialogRef.current) onClose(); }}
    >
      {content}
    </dialog>
  );
}
