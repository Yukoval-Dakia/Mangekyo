import { useId, useLayoutEffect, useRef, useState } from 'react';
import { Button, SurfaceCard } from '../ui';
import { startWorryDumpSession } from './exam-taper-worry-session';

export function WorryDumpPad({ canOpen, onFocus }: { readonly canOpen: boolean; readonly onFocus?: () => void }) {
  const [open, setOpen] = useState(false);
  const [discarded, setDiscarded] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const launch = useRef<HTMLDivElement>(null);
  const dispose = useRef<(() => void) | null>(null);
  const fieldId = useId();

  useLayoutEffect(() => {
    if (!open || !field.current) return;
    dispose.current = startWorryDumpSession(field.current, document, () => {
      setOpen(false);
      setDiscarded(true);
    });
    field.current.focus();
    return dispose.current;
  }, [open]);

  function finish(focus: boolean) {
    dispose.current?.();
    setOpen(false);
    setDiscarded(true);
    if (focus && onFocus) onFocus();
    else launch.current?.focus();
  }

  if (!canOpen && !open) return null;

  return (
    <SurfaceCard as="section" tone="lowest" className="tv2-focus">
      <div tabIndex={-1} ref={launch}>
        <h2>3 分钟杂念卸载笺</h2>
        {!open && <Button variant="text" onClick={() => { setDiscarded(false); setOpen(true); }}>写一会儿</Button>}
        {discarded && <p className="tv2-focus-why" role="status">笺内文字已清空。</p>}
      </div>
      {open && (
        <>
          <label htmlFor={fieldId}>此刻在担心什么？</label>
          <textarea id={fieldId} ref={field} className="tv2-input exam-taper-worry-field" rows={4} maxLength={8000}
            autoComplete="off" spellCheck={false} autoCorrect="off" autoCapitalize="off"
            aria-describedby={`${fieldId}-privacy`}
            onKeyDown={event => { if (event.key === 'Escape' && !event.nativeEvent.isComposing) finish(false); }} />
          <p className="tv2-focus-why" id={`${fieldId}-privacy`}>文字只留在这里。关闭、离开页面或 3 分钟后清空。</p>
          <div className="tv2-focus-actions">
            <Button variant="tonal" onClick={() => finish(true)}>收好并开始专注</Button>
            <Button variant="text" onClick={() => finish(false)}>关闭</Button>
          </div>
        </>
      )}
    </SurfaceCard>
  );
}
