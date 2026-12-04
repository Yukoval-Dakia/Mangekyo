import { useEffect, useId, useRef, type ReactNode } from 'react';
import { Icon } from '../icons';
import { ErrorBoundary } from './ErrorBoundary';
import { isImeComposing } from './ime';

export interface SideSheetProps {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  subtitle?: ReactNode;
  headerActions?: ReactNode;
  stickySubbar?: ReactNode;
  footer?: ReactNode;
  mobileMode?: 'fullscreen' | 'bottom-sheet' | undefined;
  showScrim?: boolean | undefined;
  ariaLabel?: string | undefined;
  className?: string | undefined;
  children: ReactNode;
}

export function SideSheet({
  open, onClose, title, subtitle, headerActions, stickySubbar, footer, mobileMode = 'fullscreen', showScrim = true, ariaLabel, className, children,
}: SideSheetProps) {
  const headingId = useId();
  const sheetRef = useRef<HTMLElement | null>(null);
  const prevFocus = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!open) {
      prevFocus.current?.focus();
      prevFocus.current = null;
      return;
    }
    prevFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const raf = requestAnimationFrame(() => {
      sheetRef.current?.querySelector<HTMLElement>('button:not([disabled]),[href],input:not([disabled]),textarea:not([disabled]),select:not([disabled])')?.focus();
    });
    const onKey = (e: KeyboardEvent) => {
      if (isImeComposing(e)) return;
      if (e.key === 'Escape' && !e.defaultPrevented) { e.stopPropagation(); onClose(); }
    };
    window.addEventListener('keydown', onKey);
    return () => { cancelAnimationFrame(raf); window.removeEventListener('keydown', onKey); };
  }, [open, onClose]);

  const classes = ['m3-sheet', mobileMode === 'bottom-sheet' ? 'm3-sheet--bottom' : '', className ?? ''].filter(Boolean).join(' ');
  return (
    <>
      {showScrim && <div className="m3-scrim" data-open={open} onClick={onClose} aria-hidden="true" />}
      <aside ref={sheetRef} className={classes} data-open={open} aria-label={ariaLabel} aria-labelledby={ariaLabel ? undefined : headingId} aria-hidden={!open} inert={!open}>
        <header className="m3-sheet-header">
          <div className="m3-sheet-title">
            <h2 id={headingId}>{title}</h2>
            {subtitle && <div className="m3-sheet-subtitle">{subtitle}</div>}
          </div>
          <div className="m3-sheet-actions">
            {headerActions}
            <button type="button" className="m3-btn m3-btn--text m3-btn--icon" aria-label="关闭" onClick={onClose}><Icon name="close" /></button>
          </div>
        </header>
        {stickySubbar && <div className="m3-sheet-subbar">{stickySubbar}</div>}
        <div className="m3-sheet-body">
        <ErrorBoundary scope="drawer" resetKey={open ? 'open' : 'closed'}>{children}</ErrorBoundary>
      </div>
        {footer && <footer className="m3-sheet-footer">{footer}</footer>}
      </aside>
    </>
  );
}

export function ModalDialog({
  open, onClose, title, subtitle, footer, className, children,
}: {
  open: boolean; onClose: () => void; title: ReactNode; subtitle?: ReactNode; footer?: ReactNode; className?: string | undefined; children: ReactNode;
}) {
  const headingId = useId();
  const ref = useRef<HTMLDialogElement | null>(null);
  const composingRef = useRef(false);
  const compositionEndedAt = useRef(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) el.showModal();
    else if (!open && el.open) el.close();
  }, [open]);

  const inImeGrace = () => composingRef.current || performance.now() - compositionEndedAt.current < 120;

  return (
    <dialog
      ref={ref}
      className={className ? `m3-dialog ${className}` : 'm3-dialog'}
      aria-labelledby={headingId}
      onCompositionStart={() => { composingRef.current = true; }}
      onCompositionEnd={() => {
        composingRef.current = false;
        compositionEndedAt.current = performance.now();
      }}
      onKeyDown={(e) => {
        if ((e.key === 'Escape' || e.code === 'Escape') && (isImeComposing(e) || inImeGrace())) {
          e.preventDefault();
          e.stopPropagation();
        }
      }}
      onCancel={(e) => {
        e.preventDefault();
        if (inImeGrace()) return;
        onClose();
      }}
      onClick={(e) => { if (e.target === ref.current) onClose(); }}
    >
      <header className="m3-sheet-header">
        <div className="m3-sheet-title">
          <h2 id={headingId}>{title}</h2>
          {subtitle && <div className="m3-sheet-subtitle">{subtitle}</div>}
        </div>
        <button type="button" className="m3-btn m3-btn--text m3-btn--icon" aria-label="关闭" onClick={onClose}><Icon name="close" /></button>
      </header>
      <div className="m3-sheet-body">
        <ErrorBoundary scope="drawer" resetKey={open ? 'open' : 'closed'}>{children}</ErrorBoundary>
      </div>
      {footer && <footer className="m3-sheet-footer">{footer}</footer>}
    </dialog>
  );
}
