import { useState } from 'react';
import { api, requestId } from '../api';
import { navigateHref } from '../shared/safe-navigation';
import { parseQuickPaperResponse } from '../shared/safe-values';
import { Button } from '../ui';
import type { NetworkThread } from './types';

/** 「去练 1 题」走真实 quick-paper 入口；「问同伴」携带概念语境跳转对话。 */
export function ThreadPracticeActions({
  thread,
  onNavigate,
}: {
  thread: NetworkThread;
  onNavigate?: ((href: string) => void) | undefined;
}) {
  const [state, setState] = useState<'idle' | 'busy' | 'error'>('idle');

  async function quickPaper() {
    if (state === 'busy') return;
    setState('busy');
    try {
      const result = await api<unknown>(
        `/knowledge/graph/${encodeURIComponent(thread.conceptId)}/quick-paper`,
        { method: 'POST', body: { requestId: requestId() } },
      );
      const parsed = parseQuickPaperResponse(result);
      if (parsed.kind === 'paper') {
        navigateHref(parsed.href ?? `/papers/${encodeURIComponent(parsed.paperId)}`, onNavigate);
        setState('idle');
      } else {
        setState('error');
      }
    } catch {
      setState('error');
    }
  }

  const askHref = thread.companionHref ?? '/companion?review=1';

  return (
    <>
      <Button variant="tonal" size="sm" loading={state === 'busy'} onClick={() => void quickPaper()}>
        去练 1 题
      </Button>
      <Button variant="text" size="sm" href={askHref} onNavigate={onNavigate}>
        问同伴
      </Button>
      {state === 'error' && <span className="mn-muted">暂时没有可抽的题。</span>}
    </>
  );
}
