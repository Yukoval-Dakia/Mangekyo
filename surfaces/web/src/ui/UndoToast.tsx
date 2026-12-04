import { useCallback, useEffect, useState } from 'react';
import { isImeComposing, isTextEditingTarget } from './ime';

export type UndoToastPhase = 'pending' | 'success' | 'error';

export interface UndoToastItem {
  readonly id: string;
  readonly phase: UndoToastPhase;
  readonly message: string;
  readonly detail?: string | undefined;
  readonly undoToken?: string | undefined;
  readonly undoLabel?: string | undefined;
  readonly onUndo?: ((undoToken?: string) => Promise<void> | void) | undefined;
  readonly onRetry?: (() => Promise<void> | void) | undefined;
  readonly durationMs?: number | undefined;
}

type Listener = (item: UndoToastItem | null) => void;

let currentToast: UndoToastItem | null = null;
let toastSeq = 0;
let dismissTimer: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<Listener>();

function emit(next: UndoToastItem | null) {
  currentToast = next;
  for (const listener of listeners) listener(next);
}

function scheduleDismiss(id: string, durationMs: number) {
  if (dismissTimer) clearTimeout(dismissTimer);
  if (durationMs <= 0) return;
  dismissTimer = setTimeout(() => {
    if (currentToast?.id === id) emit(null);
  }, durationMs);
}

export function dismissUndoToast(id?: string) {
  if (id && currentToast?.id !== id) return;
  if (dismissTimer) {
    clearTimeout(dismissTimer);
    dismissTimer = undefined;
  }
  emit(null);
}

export function showUndoToast(input: Omit<UndoToastItem, 'id'> & { id?: string }): string {
  const id = input.id ?? `toast-${++toastSeq}`;
  const item: UndoToastItem = { ...input, id };
  if (dismissTimer) {
    clearTimeout(dismissTimer);
    dismissTimer = undefined;
  }
  emit(item);
  if (item.phase === 'success') {
    scheduleDismiss(id, item.durationMs ?? (item.onUndo ? 7000 : 3800));
  } else if (item.phase === 'error') {
    scheduleDismiss(id, item.durationMs ?? 7000);
  }
  return id;
}

export function updateUndoToast(id: string, patch: Partial<Omit<UndoToastItem, 'id'>>) {
  if (!currentToast || currentToast.id !== id) return;
  showUndoToast({ ...currentToast, ...patch, id });
}

/**
 * Optimistic mutation runner wired to the 3-state morphing UndoToast (pending -> success / error).
 * Rolls back optimistic state automatically if the server rejects or fails.
 */
export async function runOptimisticUndoAction<T>(options: {
  readonly pendingMessage: string;
  readonly successMessage: string | ((result: T) => string);
  readonly errorMessage?: string | ((error: unknown) => string);
  readonly applyOptimistic?: () => void;
  readonly rollback?: () => void;
  readonly execute: () => Promise<T>;
  readonly getUndoToken?: (result: T) => string | undefined;
  readonly onUndo?: (undoToken: string | undefined, result: T) => Promise<void> | void;
  readonly undoLabel?: string;
}): Promise<{ ok: true; result: T } | { ok: false; error: unknown }> {
  options.applyOptimistic?.();
  const toastId = showUndoToast({ phase: 'pending', message: options.pendingMessage });
  try {
    const result = await options.execute();
    const undoToken = options.getUndoToken?.(result);
    const canUndo = Boolean(options.onUndo && (!options.getUndoToken || undoToken));
    const successText = typeof options.successMessage === 'function' ? options.successMessage(result) : options.successMessage;
    showUndoToast({
      id: toastId,
      phase: 'success',
      message: successText,
      ...(undoToken ? { undoToken } : {}),
      ...(options.undoLabel ? { undoLabel: options.undoLabel } : {}),
      ...(canUndo
        ? {
            onUndo: async token => {
              showUndoToast({ id: toastId, phase: 'pending', message: '正在撤回…' });
              try {
                await options.onUndo!(token, result);
                showUndoToast({ id: toastId, phase: 'success', message: '已撤回刚才的操作。', durationMs: 3200 });
              } catch (undoError) {
                showUndoToast({
                  id: toastId,
                  phase: 'error',
                  message: undoError instanceof Error && undoError.message ? undoError.message : '撤回未能确认，请稍后重试。',
                });
              }
            },
          }
        : {}),
    });
    return { ok: true, result };
  } catch (error) {
    options.rollback?.();
    const errText =
      typeof options.errorMessage === 'function'
        ? options.errorMessage(error)
        : options.errorMessage ?? (error instanceof Error && error.message ? error.message : '操作未能完成，已恢复原状态。');
    showUndoToast({
      id: toastId,
      phase: 'error',
      message: errText,
    });
    return { ok: false, error };
  }
}

export function UndoToastHost() {
  const [item, setItem] = useState<UndoToastItem | null>(currentToast);

  useEffect(() => {
    listeners.add(setItem);
    setItem(currentToast);
    return () => {
      listeners.delete(setItem);
    };
  }, []);

  const triggerUndo = useCallback(() => {
    if (!item || item.phase !== 'success' || !item.onUndo) return;
    void item.onUndo(item.undoToken);
  }, [item]);

  useEffect(() => {
    if (!item || item.phase !== 'success' || !item.onUndo) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event) || event.defaultPrevented || event.shiftKey || event.altKey) return;
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'z') return;
      if (isTextEditingTarget(event.target)) return;
      event.preventDefault();
      triggerUndo();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [item, triggerUndo]);

  if (!item) return null;

  return (
    <div
      className={`m3-toast m3-toast--${item.phase}`}
      role={item.phase === 'error' ? 'alert' : 'status'}
      aria-live={item.phase === 'error' ? 'assertive' : 'polite'}
    >
      <span className="m3-toast-indicator" aria-hidden="true">
        {item.phase === 'pending' ? '…' : item.phase === 'success' ? '✓' : '!'}
      </span>
      <span className="m3-toast-message">{item.message}</span>
      <div className="m3-toast-actions">
        {item.phase === 'success' && item.onUndo && (
          <button
            type="button"
            className="m3-btn m3-btn--tonal m3-btn--sm m3-toast-undo"
            onClick={triggerUndo}
            title="撤回（⌘ / Ctrl + Z）"
          >
            {item.undoLabel ?? '撤回'}
          </button>
        )}
        {item.phase === 'error' && item.onRetry && (
          <button
            type="button"
            className="m3-btn m3-btn--tonal m3-btn--sm"
            onClick={() => void item.onRetry?.()}
          >
            重试
          </button>
        )}
        {item.phase !== 'pending' && (
          <button
            type="button"
            className="m3-btn m3-btn--text m3-btn--sm m3-toast-close"
            aria-label="关闭提示"
            onClick={() => dismissUndoToast(item.id)}
          >
            ×
          </button>
        )}
      </div>
    </div>
  );
}
