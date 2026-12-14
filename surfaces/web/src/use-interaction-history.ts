import { useMemo, useState } from 'react';
import type { InteractionPrompt } from '@mangekyo/contracts/presentation';
import type { Turn } from './api';
import type { InteractionReceipt } from './presentation/mkx/Interaction';

type Entry = { turnId: string; receipt: InteractionReceipt };
type History = { sessionId: string | null; entries: Entry[] };

// The prompt may be cleared by SSE before the respond request resolves. Keep its original turn in the callback.
export function useInteractionHistory(
  sessionId: string | null, turnId: string | null | undefined, turns: readonly Turn[] | undefined, incoming: InteractionPrompt | undefined,
) {
  const [history, setHistory] = useState<History>({ sessionId, entries: [] });
  if (history.sessionId !== sessionId) setHistory({ sessionId, entries: [] });

  const { byTurn, waiting } = useMemo(() => {
    const byTurn = new Map<string, InteractionReceipt[]>();
    const waiting: InteractionReceipt[] = [];
    const loaded = new Set(turns?.map(turn => turn.turnId));
    for (const { turnId, receipt } of history.entries) {
      if (!loaded.has(turnId)) waiting.push(receipt);
      else {
        const items = byTurn.get(turnId) ?? [];
        items.push(receipt);
        byTurn.set(turnId, items);
      }
    }
    return { byTurn, waiting };
  }, [history, turns]);

  const prompt = turnId && !history.entries.some(({ receipt }) => receipt.prompt.checkId === incoming?.checkId) ? incoming : undefined;
  function finish(receipt: InteractionReceipt) {
    if (!turnId) return;
    setHistory(prev => {
      if (prev.sessionId !== sessionId || prev.entries.some(item => item.receipt.prompt.checkId === receipt.prompt.checkId)) return prev;
      return { sessionId, entries: [...prev.entries, { turnId, receipt }] };
    });
  }
  return { prompt, finish, byTurn, waiting };
}
