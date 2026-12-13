import { useEffect, useState } from 'react';
import { formatLearnerError, requestId, sessionPath, type Session } from '../api';

type SteerCheck = {
  mode: string;
  pending: boolean;
  sessionId?: string | null | undefined;
  sessionStatus?: string | undefined;
  currentTurnId?: string | null | undefined;
  unavailable: boolean;
  cancelling: boolean;
  hasRetry: boolean;
};
export const canSteerCompanionTurn = (i: SteerCheck): boolean =>
  i.mode === 'companion' && i.pending && i.sessionStatus === 'pending' &&
    Boolean(i.sessionId && i.currentTurnId) && !i.unavailable && !i.cancelling && !i.hasRetry;

export function useCompanionSteer(
  check: SteerCheck,
  postTurn: (path: string, body: Record<string, unknown>, reqId: string) => Promise<Session>,
  reload: () => void,
  pinToBottom: () => void,
) {
  const { sessionId, sessionStatus, currentTurnId } = check;
  const canSteer = canSteerCompanionTurn(check);
  const [steer, setSteer] = useState({
    draft: '',
    sending: false,
    error: '',
    list: [] as { id: string; text: string }[],
  });
  useEffect(() => {
    if (sessionStatus !== 'pending') {
      setSteer(prev => prev.list.length || prev.error ? { ...prev, list: [], error: '' } : prev);
    }
  }, [sessionStatus, currentTurnId]);

  function editSteer(text: string) {
    setSteer(prev => ({ ...prev, draft: text.slice(0, 4000) }));
  }

  async function submitSteer() {
    const text = steer.draft.trim();
    if (!canSteer || steer.sending || !text || text.length > 4000 || !sessionId || !currentTurnId) return;
    setSteer(prev => ({ ...prev, sending: true, error: '' }));
    const reqId = requestId();
    try {
      const response = await postTurn(`${sessionPath(sessionId)}/answers`, { parentId: currentTurnId, answer: text }, reqId);
      if (response.currentTurnId !== currentTurnId) {
        setSteer({ draft: '', sending: false, error: '', list: [] });
        reload();
        return;
      }
      setSteer(prev => ({ ...prev, draft: '', sending: false, list: [...prev.list, { id: reqId, text }] }));
      pinToBottom();
    } catch (error) {
      const message = formatLearnerError(error, '中途插话暂时未送达，内容已保留，可重试。');
      setSteer(prev => ({ ...prev, sending: false, error: message }));
    }
  }

  return { canSteer, steer, editSteer, submitSteer };
}
