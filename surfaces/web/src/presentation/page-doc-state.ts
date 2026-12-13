import { createContext, createElement, useCallback, useContext, useMemo, useSyncExternalStore, type ReactNode } from 'react';
import {
  createPageDocStateStore, pageDocState, type PageDocStateSnapshot, type PageDocStateStore, type SymValue,
} from '../../../shared/presentation/page-doc-state.ts';

export {
  createPageDocStateStore, extractSymBridgePatch, hasSymDirective, MK_SYM_BOTH_PREFIX, MK_SYM_PREFIX,
  MK_SYM_VAL_PREFIX, pageDocState, parseSymHref, sanitizeSymKey, sanitizeSymValue, SYM_KEY_RE,
  transformSymSpansToMarkdown, type SymRoleTone, type PageDocStateSnapshot, type PageDocStateStore, type SymValue,
} from '../../../shared/presentation/page-doc-state.ts';

export interface PageDocScopeContextValue {
  readonly scopeId: string;
  readonly store: PageDocStateStore;
}

const PageDocStateContext = createContext<PageDocScopeContextValue | null>(null);
const IDLE_SNAPSHOT: PageDocStateSnapshot = Object.freeze({
  scopeId: '', activeSym: null, values: Object.freeze({}), symRoles: Object.freeze(Object.create(null)),
});
const noopSubscribe = () => () => {};

export function PageDocStateProvider({
  scopeId, store, children,
}: {
  readonly scopeId: string;
  readonly store?: PageDocStateStore | undefined;
  readonly children?: ReactNode | undefined;
}) {
  // Keep the page store local to this mounted instance unless a caller explicitly shares one.
  const value = useMemo<PageDocScopeContextValue>(() => ({
    scopeId, store: store ?? createPageDocStateStore(),
  }), [scopeId, store]);
  return createElement(PageDocStateContext.Provider, { value }, children);
}

export function usePageDocScope(): PageDocScopeContextValue | null {
  return useContext(PageDocStateContext);
}

export function usePageDocState(scopeIdOverride?: string, storeOverride?: PageDocStateStore) {
  const ctx = useContext(PageDocStateContext);
  const scopeId = scopeIdOverride !== undefined ? scopeIdOverride : (ctx?.scopeId ?? '');
  const store = storeOverride ?? ctx?.store ?? pageDocState;

  const subscribe = useCallback(
    (listener: () => void) => (scopeId ? store.subscribe(scopeId, listener) : noopSubscribe()),
    [store, scopeId],
  );
  const getSnapshot = useCallback(
    () => (scopeId ? store.getSnapshot(scopeId) : IDLE_SNAPSHOT),
    [store, scopeId],
  );
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  const setActiveSym = useCallback((sym: string | null) => {
    if (scopeId) store.setActiveSym(scopeId, sym);
  }, [store, scopeId]);
  const setSymValue = useCallback((key: string, value: SymValue) => {
    if (scopeId) store.setSymValue(scopeId, key, value);
  }, [store, scopeId]);
  const setSymValues = useCallback((patch: Readonly<Record<string, unknown>>) => {
    if (scopeId) store.setSymValues(scopeId, patch);
  }, [store, scopeId]);

  return {
    scopeId,
    store,
    snapshot,
    activeSym: snapshot.activeSym,
    values: snapshot.values,
    symRoles: snapshot.symRoles,
    setActiveSym,
    setSymValue,
    setSymValues,
  };
}
