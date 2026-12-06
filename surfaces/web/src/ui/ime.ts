import { useCallback, useEffect, useState } from 'react';
import { remember, remembered } from '../api';

export interface ImeKeyLike {
  readonly isComposing?: boolean | undefined;
  readonly keyCode?: number | undefined;
  readonly nativeEvent?: {
    readonly isComposing?: boolean | undefined;
    readonly keyCode?: number | undefined;
  } | undefined;
}

/**
 * Safari/WebKit-safe Chinese/CJK IME composition guard.
 * Checks both React synthetic events and native KeyboardEvents, including keyCode === 229.
 */
export function isImeComposing(event: ImeKeyLike | null | undefined): boolean {
  if (!event) return false;
  return Boolean(
    event.nativeEvent?.isComposing ||
    event.isComposing ||
    event.nativeEvent?.keyCode === 229 ||
    event.keyCode === 229,
  );
}

/** Returns true when keyboard focus is inside a text-entry control (so global shortcuts like Cmd+Z stay scoped). */
export function isTextEditingTarget(target: EventTarget | null): boolean {
  if (!target || typeof HTMLElement === 'undefined' || !(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') {
    const type = ((target as HTMLInputElement).type || 'text').toLowerCase();
    return !['button', 'submit', 'reset', 'checkbox', 'radio', 'file', 'image'].includes(type);
  }
  return false;
}

/** Persistent local draft hook backed by localStorage (remember/remembered), cleared explicitly after server ACK. */
export function usePersistentDraft(storageKey: string, fallback = '') {
  const [value, setValueState] = useState<string>(() => remembered(storageKey) ?? fallback);

  useEffect(() => {
    const stored = remembered(storageKey);
    setValueState(stored !== null ? stored : fallback);
  }, [storageKey, fallback]);

  const setValue = useCallback(
    (next: string | ((prev: string) => string)) => {
      setValueState(prev => {
        const resolved = typeof next === 'function' ? next(prev) : next;
        remember(storageKey, resolved || null);
        return resolved;
      });
    },
    [storageKey],
  );

  const clear = useCallback(() => {
    setValueState('');
    remember(storageKey, null);
  }, [storageKey]);

  return [value, setValue, clear] as const;
}
