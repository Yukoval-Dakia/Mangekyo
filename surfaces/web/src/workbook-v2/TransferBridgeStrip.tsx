import { useState } from 'react';
import { Button, useLiveResource } from '../ui';
import { loadDualBacktrace } from './api.ts';
import { DualBacktraceDrawer } from './DualBacktraceDrawer.tsx';
import type { DualBacktraceResult } from './types.ts';

/** Post-submission structural bridge over the existing authorized backtrace read. */
export function TransferBridgeStrip(props: {
  readonly paperId: string; readonly questionId: string; readonly questionNumber: number; readonly attemptId: string;
}) {
  const [open, setOpen] = useState(false);
  const resource = useLiveResource<DualBacktraceResult>({
    fetcher: signal => loadDualBacktrace(props.paperId, props.questionId, signal, props.attemptId),
    watchDeletionWatermark: true, refreshOnFocus: true, keepStaleOnError: false,
  });
  const bridge = resource.error ? undefined : resource.data?.transferBridge;
  if (!bridge) return null;
  return (
    <section className="wbv2-feedback wbv2-bridge" aria-label="跨场同构对照">
      <p className="wbv2-bridge-lines">{bridge.lines[0]}<br />{bridge.lines[1]}</p>      <Button variant="text" size="sm" onClick={() => setOpen(true)}>{bridge.traceLabel}</Button>
      <DualBacktraceDrawer open={open} onClose={() => setOpen(false)} paperId={props.paperId} questionId={props.questionId}
        questionNumber={props.questionNumber} attemptId={props.attemptId} resource={resource} />
    </section>
  );
}
