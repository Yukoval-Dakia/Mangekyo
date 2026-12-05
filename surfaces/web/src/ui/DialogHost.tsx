import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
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
  /** When `variant="side"` and the viewport is a wide desktop (>=1100px), render as a
   *  non-modal docked workslot: no scrim, no Tab focus trap, `role="complementary"`.
   *  Narrow viewports keep strict modal sheet semantics regardless of this flag. */
  dockable?: boolean | undefined;
  ariaLabel?: string | undefined;
  className?: string | undefined;
  children: ReactNode;
}

const FOCUSABLE = 'button:not([disabled]),[href],input:not([disabled]),textarea:not([disabled]),select:not([disabled]),[tabindex]:not([tabindex="-1"])';
const DESKTOP_QUERY = '(min-width: 1100px)';

function visibleFocusables(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(el => {
    if (el.closest('[hidden],[inert]')) return false;
    const fn = (el as HTMLElement & { checkVisibility?: (o?: { visibilityProperty?: boolean }) => boolean }).checkVisibility;
    return typeof fn === 'function' ? fn.call(el, { visibilityProperty: true }) : true;
  });
}

function useDesktopDock(enabled: boolean): boolean {
  const [desktop, setDesktop] = useState(() =>
    Boolean(enabled && typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(DESKTOP_QUERY).matches),
  );
  useEffect(() => {
    if (!enabled || typeof window.matchMedia !== 'function') { setDesktop(false); return; }
    const mq = window.matchMedia(DESKTOP_QUERY);
    const sync = () => setDesktop(mq.matches);
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, [enabled]);
  return enabled && desktop;
}

export function DialogHost({
  open, onClose, variant = 'modal', title, subtitle, headerActions, stickySubbar, footer,
  mobileMode = 'fullscreen', showScrim = true, dismissible = true, dockable = false, ariaLabel, className, children,
}: DialogHostProps) {
  const headingId = useId();
  const asideRef = useRef<HTMLElement | null>(null);
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const prevFocus = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  const dismissibleRef = useRef(dismissible);
  onCloseRef.current = onClose;
  dismissibleRef.current = dismissible;
  const ime = useRef({ composing: false, endedAt: 0 });
  const isSide = variant === 'side';
  const isDesktop = useDesktopDock(isSide && dockable);
  const docked = isDesktop;

  useEffect(() => {
    if (!isSide) {
      const el = dialogRef.current;
      if (el && open && !el.open) el.showModal();
      else if (el && !open && el.open) el.close();
      return;
    }
    if (!open) return;
    prevFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    // Modal sheet steals focus into the sheet; a docked non-modal workslot leaves focus
    // where the learner is working so Tab flows freely between main surface and workslot.
    const raf = docked ? 0 : requestAnimationFrame(() => {
      const root = asideRef.current;
      if (root) (visibleFocusables(root)[0] ?? root).focus();
    });
    const onKey = (e: KeyboardEvent) => {
      if (isImeComposing(e) || e.defaultPrevented) return;
      if (e.key === 'Escape' && dismissibleRef.current) {
        e.stopPropagation();
        onCloseRef.current();
        return;
      }
      // Focus trap applies ONLY to the strict modal sheet (narrow viewport or non-dockable).
      if (!docked && e.key === 'Tab' && asideRef.current) {
        const root = asideRef.current;
        const nodes = visibleFocusables(root);
        if (!nodes.length) { e.preventDefault(); root.focus(); return; }
        const first = nodes[0]!;
        const last = nodes[nodes.length - 1]!;
        const active = document.activeElement as HTMLElement | null;
        if (e.shiftKey) {
          if (!active || !root.contains(active) || active === root || active === first) { e.preventDefault(); last.focus(); }
        } else if (!active || !root.contains(active) || active === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      window.removeEventListener('keydown', onKey);
      const prev = prevFocus.current;
      prevFocus.current = null;
      // Restore focus to the opener without clobbering main surface scroll/selection.
      if (prev?.isConnected) prev.focus({ preventScroll: true });
    };
  }, [isSide, open, docked]);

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
    const cls = [
      'm3-sheet',
      mobileMode === 'bottom-sheet' ? 'm3-sheet--bottom' : '',
      docked ? 'm3-sheet--docked' : '',
      className ?? '',
    ].filter(Boolean).join(' ');
    const effectiveScrim = showScrim || (Boolean(dockable) && !isDesktop);
    const scrimVisible = effectiveScrim && !docked;
    return (
      <>
        {scrimVisible && <div className="m3-scrim" data-open={open} onClick={() => dismissible && onClose()} aria-hidden="true" />}
        <aside
          ref={asideRef}
          className={cls}
          role={docked ? 'complementary' : 'dialog'}
          aria-modal={open ? String(!docked) as 'true' | 'false' : undefined}
          tabIndex={-1}
          data-open={open}
          data-docked={docked || undefined}
          aria-label={ariaLabel}
          aria-labelledby={ariaLabel ? undefined : headingId}
          aria-hidden={!open}
          inert={!open}
        >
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
