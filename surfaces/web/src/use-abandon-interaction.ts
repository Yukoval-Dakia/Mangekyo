import { useEffect, useRef } from 'react';
import { apiFetch, sessionPath } from './api';

export function useAbandonInteraction(sessionId: string | null, turnId?: string | null) {
  const viewing = useRef<string | null>(null);
  useEffect(() => {
    viewing.current = sessionId;
    if (!sessionId || !turnId) return;
    const abandon = () => {
      void apiFetch(`/api${sessionPath(sessionId)}/abandon`, {
        method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ turnId }), emitAuth: false,
      }).catch(() => { /* The next submission also abandons an unanswered interaction. */ });
    };
    window.addEventListener('pagehide', abandon);
    return () => {
      window.removeEventListener('pagehide', abandon);
      viewing.current = null;
      // Let the next effect distinguish navigation from a normal turn update or StrictMode remount.
      queueMicrotask(() => { if (viewing.current !== sessionId) abandon(); });
    };
  }, [sessionId, turnId]);
}
