import { useState } from 'react';
import { api, requestId } from '../api';
import { subscribeDeletionWatermark } from '../deletion-watermark';
import { Button } from './Button';
import { runOptimisticUndoAction } from './UndoToast';
import { useLiveResource } from './useLiveResource';

export type CodeTraceSource = { id: string; rev: number; itemId: string };
export type RevisionPair = { ref: { kind: 'critique_revision_pair'; id: string; rev: number; noteId: string }; summary: string };
type Trace = RevisionPair['ref']
  | { kind: 'stroke_hotspot'; id: string; rev: number; runId: string; issuanceId: string; index: number }
  | (CodeTraceSource & { kind: 'code_trace_frame'; caseId: string; line: number; index: number });
type Receipt = { ref: { id: string; rev: number }; undo_token: string };

const event = 'mangekyo:process-trace';
function invalidate() {
  window.dispatchEvent(new Event(event));
  if (typeof BroadcastChannel !== 'undefined') {
    const bus = new BroadcastChannel(event);
    bus.postMessage(null);
    bus.close();
  }
}

export function subscribeProcessTraces(onChange: () => void) {
  const refresh = () => onChange();
  const unsubscribe = subscribeDeletionWatermark(refresh);
  const bus = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(event) : undefined;
  bus?.addEventListener('message', refresh);
  window.addEventListener(event, refresh);
  return () => {
    bus?.close();
    window.removeEventListener(event, refresh);
    unsubscribe();
  };
}

export function ConceptTraces({ id }: { id?: string }) {
  const path = '/memory/process-traces' + (id ? '/' + encodeURIComponent(id) : '');
  const { data, refreshing, error } = useLiveResource<string[]>({
    path, fetcher: signal => api(path, { signal, cache: 'no-store' }),
    subscribe: subscribeProcessTraces, refreshOnFocus: true, keepStaleOnError: false,
  });
  if (error || refreshing || !Array.isArray(data) || !data.length) return null;
  return <section aria-label="我的避坑锚"><h4>{id ? '我的避坑锚' : '尚未关联概念的避坑锚'}</h4>
    <ul>{data.map((text, i) => <li key={i}>{text}</li>)}</ul>
  </section>;
}

export function ProcessTraceAnchorPill({ trace, disabled }: { trace: Trace; disabled?: boolean }) {
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState('');
  const key = JSON.stringify(trace);
  async function saveAnchor() {
    if (busy || disabled || saved === key) return;
    setBusy(true);
    await runOptimisticUndoAction({
      pendingMessage: '正在核对这处卡点…', successMessage: '已把这处卡点收成避坑锚', undoLabel: '撤销',
      execute: async () => {
        const receipt = await api<Receipt>('/memory/preferences', {
          method: 'POST', body: { requestId: requestId(), processTrace: trace },
        });
        if (!receipt?.ref?.id || !receipt.ref.rev || !receipt.undo_token) throw new Error('避坑锚回执不完整。');
        setSaved(key);
        invalidate();
        return receipt;
      },
      getUndoToken: receipt => receipt.undo_token,
      onUndo: async (undo_token, { ref }) => {
        const result = await api<Pick<Receipt, 'ref'>>('/memory/preferences/' + encodeURIComponent(ref.id), {
          method: 'POST', body: { action: 'retract', expectedRev: ref.rev, undo_token, requestId: requestId() },
        });
        if (result?.ref?.id !== ref.id || result.ref.rev <= ref.rev) throw new Error('撤回回执无效。');
        setSaved(current => current === key ? '' : current);
        invalidate();
      },
    });
    setBusy(false);
  }

  return (
    <Button variant={saved === key ? 'text' : 'tonal'} size="sm" loading={busy} disabled={disabled || saved === key}
      onClick={() => void saveAnchor()}>
      {saved === key ? '已收成避坑锚' : '把这处卡点收成避坑锚'}
    </Button>
  );
}
