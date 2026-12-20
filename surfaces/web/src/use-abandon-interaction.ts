import { useEffect, useRef } from 'react';
import { apiFetch, sessionPath } from './api';

type AbandonReason = 'pagehide' | 'switch_session';

export function useAbandonInteraction(sessionId: string | null, turnId?: string | null) {
  const viewing = useRef<string | null>(null);
  useEffect(() => {
    viewing.current = sessionId;
    if (!sessionId || !turnId) return;
    let sent = false;
    const abandon = (reason: AbandonReason) => {
      if (sent) return;
      sent = true;
      void apiFetch(`/api${sessionPath(sessionId)}/abandon`, {
        method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ turnId, reason }), emitAuth: false,
      }).catch(() => { /* The next submission also abandons an unanswered interaction. */ });
    };
    const onPageHide = () => abandon('pagehide');
    window.addEventListener('pagehide', onPageHide);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      viewing.current = null;
      // Let the next effect distinguish navigation from a normal turn update or StrictMode remount.
      queueMicrotask(() => { if (viewing.current !== sessionId) abandon('switch_session'); });
    };
  }, [sessionId, turnId]);
}
