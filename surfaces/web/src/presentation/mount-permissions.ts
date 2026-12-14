import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react';
import { mountBatches, unresolved, type PartialMountPermissions } from './mount-coverage.ts';

export type MountPermissions = { sessionId: string; ids: ReadonlySet<string>; connection: symbol };
const MOUNT_ID_RE = /^[A-Za-z0-9_-]{1,100}$/;

type PermissionFrame = PartialMountPermissions & { authorizedMountIds: string[]; unavailableTurnIds?: string[] };

function readIds(data: string, sessionId: string): PermissionFrame | undefined {
  try {
    const msg = JSON.parse(data);
    if (msg?.sessionId === sessionId && Array.isArray(msg.authorizedMountIds) &&
      (msg.unavailableTurnIds === undefined || (Array.isArray(msg.unavailableTurnIds) &&
        msg.unavailableTurnIds.every((id: unknown) => typeof id === 'string'))) &&
      msg.authorizedMountIds.every((id: unknown) => typeof id === 'string' && MOUNT_ID_RE.test(id))) return msg;
  } catch { /* unreadable frame confirms no mounts */ }
  return undefined;
}

export function useMountPermissionsTracker(
  sessionId: string | null,
  active: boolean,
  known: (id: string) => string[],
  onFrame: (sessionId: string, removed: string[], unknown: string[], ids: ReadonlySet<string>, unavailable?: string[]) => void,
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
    return { knownIds, hints, covered: new Set(hints) };
  }, [ensureHistory]);

  const bind = useCallback((stream: EventSource, watchedSession: string, covered: Set<string>, knownIds: Set<string>) => {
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
      const msg = readIds(event.data, watchedSession);
      if (!msg) return unconfirmed();
      const ids = new Set(msg.authorizedMountIds);
      for (const id of grants.withdrawn) ids.delete(id);
      const missing = [...knownIds].filter((id) => !ids.has(id) && !grants.withdrawn.has(id));
      const removed = missing.filter((id) => !unresolved(msg, id, covered));
      const unknown = missing.filter((id) => unresolved(msg, id, covered));
      for (const id of removed) { grants.withdrawn.add(id); knownIds.delete(id); }
      for (const id of ids) { knownIds.add(id); covered.add(id); }
      frame(watchedSession, removed, unknown, ids, msg.unavailableTurnIds);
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
  useEffect(() => { if (!active || !sessionId) setConfirmed(undefined); }, [active, sessionId]);
  return { permissions: active && confirmed?.sessionId === sessionId ? confirmed : undefined, seedHints, bind, clear };
}
