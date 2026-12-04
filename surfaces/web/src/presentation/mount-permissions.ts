import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react';
import { sessionEvents } from '../api';
import { mountBatches, unresolved, type PartialMountPermissions } from './mount-coverage.ts';

export type MountPermissions = { sessionId: string; ids: ReadonlySet<string>; connection: symbol };

function readIds(data: string, sessionId: string): (PartialMountPermissions & { authorizedMountIds: string[] }) | undefined {
  try {
    const message = JSON.parse(data);
    if (message?.sessionId === sessionId && Array.isArray(message.authorizedMountIds) &&
        message.authorizedMountIds.every((id: unknown) => typeof id === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(id)))
      return message;
  } catch { /* An unreadable frame cannot confirm any mount. */ }
  return undefined;
}

export function useMountPermissionsTracker(
  sessionId: string | null,
  active: boolean,
  known: (id: string) => string[],
  onFrame: (sessionId: string, removed: string[], unknown: string[], ids: ReadonlySet<string>) => void,
) {
  const [confirmed, setConfirmed] = useState<MountPermissions>();
  const frame = useEffectEvent(onFrame);
  const getKnown = useEffectEvent(known);
  const history = useRef<{ sessionId: string; previous: Set<string>; withdrawn: Set<string> }>(undefined);

  const ensureHistory = useCallback((watchedSession: string) => {
    if (history.current?.sessionId !== watchedSession) {
      history.current = { sessionId: watchedSession, previous: new Set(), withdrawn: new Set() };
    }
    return history.current;
  }, []);

  const seedHints = useCallback((watchedSession: string) => {
    const grants = ensureHistory(watchedSession);
    const knownIds = new Set([...grants.previous, ...getKnown(watchedSession)]);
    const hints = mountBatches(knownIds)[0] ?? [];
    const covered = new Set(hints);
    return { knownIds, hints, covered };
  }, [ensureHistory]);

  const bind = useCallback((
    stream: EventSource,
    watchedSession: string,
    covered: Set<string>,
    knownIds: Set<string>,
  ) => {
    const grants = ensureHistory(watchedSession);
    let detached = false;
    let connection = Symbol();

    const unconfirmed = () => {
      if (detached) return;
      connection = Symbol();
      setConfirmed(undefined);
    };

    const onMountPermissions = (event: MessageEvent<string>) => {
      if (detached || stream.readyState !== EventSource.OPEN) return;
      const message = readIds(event.data, watchedSession);
      if (!message) return unconfirmed();
      const ids = new Set(message.authorizedMountIds);
      for (const id of grants.withdrawn) ids.delete(id);
      const missing = [...knownIds].filter(id => !ids.has(id) && !grants.withdrawn.has(id));
      const removed = missing.filter(id => !unresolved(message, id, covered));
      const unknown = missing.filter(id => unresolved(message, id, covered));
      for (const id of removed) grants.withdrawn.add(id);
      for (const id of removed) knownIds.delete(id);
      for (const id of ids) { knownIds.add(id); covered.add(id); }
      frame(watchedSession, removed, unknown, ids);
      grants.previous = knownIds;
      setConfirmed({ sessionId: watchedSession, ids, connection });
    };

    stream.addEventListener('mount-permissions', onMountPermissions as EventListener);
    stream.addEventListener('session-error', unconfirmed);
    return () => {
      detached = true;
      stream.removeEventListener('mount-permissions', onMountPermissions as EventListener);
      stream.removeEventListener('session-error', unconfirmed);
      setConfirmed(undefined);
    };
  }, [ensureHistory]);

  const clear = useCallback(() => setConfirmed(undefined), []);

  useEffect(() => {
    if (!active || !sessionId) setConfirmed(undefined);
  }, [active, sessionId]);

  const permissions = active && confirmed?.sessionId === sessionId ? confirmed : undefined;
  return { permissions, seedHints, bind, clear };
}

// Standalone fallback for callers that do not already hold a unified session EventSource.
export function useMountPermissions(
  sessionId: string | null,
  active: boolean,
  known: (id: string) => string[],
  onFrame: (sessionId: string, removed: string[], unknown: string[], ids: ReadonlySet<string>) => void,
) {
  const { permissions, seedHints, bind } = useMountPermissionsTracker(sessionId, active, known, onFrame);
  useEffect(() => {
    if (!sessionId || !active) return;
    let source: EventSource | undefined;
    let unbind: (() => void) | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;

    function close() {
      clearTimeout(retry);
      unbind?.();
      unbind = undefined;
      source?.close();
      source = undefined;
    }

    function connect() {
      close();
      if (document.visibilityState !== 'visible') return;
      const { knownIds, hints, covered } = seedHints(sessionId!);
      const stream = sessionEvents(sessionId!, hints, { watchMounts: true });
      source = stream;
      unbind = bind(stream, sessionId!, covered, knownIds);
      stream.onerror = () => {
        if (source !== stream) return;
        close();
        retry = setTimeout(connect, 1000);
      };
    }

    connect();
    document.addEventListener('visibilitychange', connect);
    window.addEventListener('pagehide', close);
    window.addEventListener('pageshow', connect);
    return () => {
      document.removeEventListener('visibilitychange', connect);
      window.removeEventListener('pagehide', close);
      window.removeEventListener('pageshow', connect);
      close();
    };
  }, [sessionId, active, seedHints, bind]);

  return permissions;
}
