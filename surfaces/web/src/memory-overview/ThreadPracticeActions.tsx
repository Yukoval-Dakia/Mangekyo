import { useState } from 'react';
import { api, requestId } from '../api';
import { navigateHref } from '../shared/safe-navigation';
import { parseQuickPaperResponse } from '../shared/safe-values';
import type { NetworkThread } from './types';

/** 「去练 1 题」走真实 quick-paper 入口；「问同伴」携带概念语境跳转对话。 */
export function ThreadPracticeActions({ thread }: { thread: NetworkThread }) {
  const [state, setState] = useState<'idle' | 'busy' | 'error'>('idle');

  async function quickPaper() {
    if (state === 'busy') return;
    setState('busy');
    try {
      const result = await api<unknown>(`/knowledge/graph/${encodeURIComponent(thread.conceptId)}/quick-paper`,
        { method: 'POST', body: { requestId: requestId() } });
      const parsed = parseQuickPaperResponse(result);
      if (parsed.kind === 'paper') {
        navigateHref(parsed.href ?? `/papers/${encodeURIComponent(parsed.paperId)}`);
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
      <button type="button" className="tonal-button" disabled={state === 'busy'} onClick={() => void quickPaper()}>
        {state === 'busy' ? '抽题中…' : '去练 1 题'}
      </button>
      <a className="text-button" href={askHref}>问同伴</a>
      {state === 'error' && <span className="mn-muted">暂时没有可抽的题。</span>}
    </>
  );
}
