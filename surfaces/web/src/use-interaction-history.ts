import { useMemo, useState } from 'react';
import type { InteractionPrompt } from '@mangekyo/contracts/presentation';
import type { InteractionSummary, Session } from './api';
import type { InteractionReceipt } from './presentation/mkx/Interaction';

type Receipt = InteractionReceipt | InteractionSummary;
type Entry = { turnId: string; receipt: InteractionReceipt };
type History = { sessionId: string | null; turns: Session['turns'] | undefined; local: Map<string, Entry> };

// The prompt may be cleared by SSE before the respond request resolves. Keep its original turn in the callback.
export function useInteractionHistory(
  sessionId: string | null, turnId: string | null | undefined, session: Session | undefined, incoming: InteractionPrompt | undefined,
) {
  const current = session?.id === sessionId ? session : undefined;
  const { turns, interactionReceipts } = current ?? {};
  const pending = current?.status === 'pending' ? current.currentTurnId : undefined;
  const [history, setHistory] = useState<History>(() => ({ sessionId, turns, local: new Map() }));

  // SSE progress preserves the turns array. A fresh read supersedes local receipts, including any omissions.
  if (history.sessionId !== sessionId || history.turns !== turns) {
    const local = new Map<string, Entry>();
    if (history.sessionId === sessionId) {
      for (const summary of interactionReceipts ?? []) {
        const entry = history.local.get(summary.checkId);
        if (entry?.turnId === summary.turnId && entry.receipt.state === summary.state) local.set(summary.checkId, entry);
      }
    }
    setHistory({ sessionId, turns, local });
  }

  const { byTurn, waiting, seen } = useMemo(() => {
    const byTurn = new Map<string, Receipt[]>();
    const waiting: Receipt[] = [];
    const seen = new Set<string>();
    const loaded = new Set(turns?.map(turn => turn.turnId));
    for (const summary of interactionReceipts ?? []) {
      const { checkId, turnId } = summary;
      if (seen.has(checkId) || (!loaded.has(turnId) && turnId !== pending)) continue;
      seen.add(checkId);
      const receipt = history.local.get(checkId)?.receipt ?? summary;
      if (loaded.has(turnId)) {
        const items = byTurn.get(turnId) ?? [];
        items.push(receipt);
        byTurn.set(turnId, items);
      } else waiting.push(receipt);
    }
    for (const [id, entry] of history.local) {
      if (seen.has(id)) continue;
      seen.add(id);
      if (entry.turnId === pending || entry.turnId === turnId) waiting.push(entry.receipt);
    }
    return { byTurn, waiting, seen };
  }, [history, turns, interactionReceipts, pending, turnId]);

  const prompt = turnId && incoming && !seen.has(incoming.checkId) ? incoming : undefined;
  function finish(receipt: InteractionReceipt) {
    if (!turnId) return;
    setHistory(prev => {
      const id = receipt.prompt.checkId;
      if (prev.sessionId !== sessionId || prev.local.has(id)) return prev;
      return { ...prev, local: new Map(prev.local).set(id, { turnId, receipt }) };
    });
  }
  return { prompt, finish, byTurn, waiting };
}
