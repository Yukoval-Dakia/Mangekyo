import { useLayoutEffect, useRef, useState } from 'react';
import { api, ApiError, requestId } from './api';
import { notifyAccessChange } from './deletion-watermark';
import { Disclosure } from './ui';

type AnnotationItem = {
  annotationId: string; sourceId: string; ref: string; kind: 'highlight' | 'note'; note?: string;
  factRev: number; rev?: number; teaching: boolean;
  quote: string; start?: number; end?: number; occurrenceIndex?: number;
};
type AnnotationList = { hidden: boolean; sourceId?: string; items: AnnotationItem[] };
type Failure = { id: string; message: string; conflictRev?: number };
type ReadState = 'checking' | 'failed' | 'hidden' | 'empty' | AnnotationItem[];

export function IntakeAnnotations({ sourceId, revision, refresh, blocked, isCurrent, jump }: {
  sourceId: string; revision: number; refresh: number; blocked: boolean;
  isCurrent: () => boolean; jump: (item: AnnotationItem) => Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  const [located, setLocated] = useState<{ item: AnnotationItem; found: boolean }>();
  const [read, setRead] = useState<ReadState>('checking');
  const [retry, setRetry] = useState(0);
  const [writing, setWriting] = useState(false);
  const [failure, setFailure] = useState<Failure>();
  const alert = useRef<HTMLParagraphElement>(null);
  const ready = useRef(false);
  const revisions = useRef(new Map<string, number>());
  const deleted = useRef(new Set<string>());

  // Access invalidations advance refresh even when the original's revision stays unchanged.
  useLayoutEffect(() => {
    setRead('checking');
    if (blocked || writing || document.hidden) return;
    const ac = new AbortController();
    function hide() {
      if (!document.hidden) return;
      ac.abort();
      ready.current = false;
      setRead('checking');
    }
    document.addEventListener('visibilitychange', hide);
    void api<AnnotationList>(`/bus/annotations?sourceId=${encodeURIComponent(sourceId)}`, {
      signal: ac.signal, cache: 'no-store',
    }).then(result => {
      if (ac.signal.aborted) return;
      if (result.hidden) return setRead('hidden');
      if (result.sourceId !== sourceId || !Array.isArray(result.items) || result.items.some(item =>
        item.sourceId !== sourceId || !item.annotationId || deleted.current.has(item.annotationId) ||
        !Number.isSafeInteger(item.factRev) || item.factRev < (revisions.current.get(item.annotationId) ?? 1) ||
        (failure?.id === item.annotationId && item.factRev === failure.conflictRev) || typeof item.teaching !== 'boolean'
      )) return setRead('failed');
      if (!result.items.length && !revisions.current.size) return setRead('empty');
      for (const item of result.items) revisions.current.set(item.annotationId, item.factRev);
      ready.current = true;
      setRead(result.items);
    }).catch(() => { if (!ac.signal.aborted) setRead('failed'); });
    return () => {
      ac.abort();
      ready.current = false;
      document.removeEventListener('visibilitychange', hide);
    };
  }, [sourceId, revision, refresh, blocked, writing, retry, failure]);

  useLayoutEffect(() => {
    if (failure) alert.current?.focus();
  }, [failure]);

  async function change(item: AnnotationItem, operation: 'delete' | 'teaching') {
    if (!ready.current || !isCurrent() || document.hidden || navigator.onLine === false) return;
    ready.current = false;
    setWriting(true);
    setFailure(undefined);
    const remove = operation === 'delete';
    const { annotationId, factRev, teaching, ref } = item;
    try {
      if (remove) {
        await api('/bus/annotations', { method: 'POST', body: { ref, sourceId, requestId: requestId(), annotationId, delete: true } });
        deleted.current.add(annotationId);
      } else {
        const receipt = await api<{ rev: number }>(`/workspace/access/records/${encodeURIComponent(annotationId)}`, {
          method: 'PUT', body: { expectedRev: factRev, enabled: !teaching },
        });
        revisions.current.set(annotationId, receipt.rev);
      }
      notifyAccessChange();
    } catch (error) {
      const action = remove ? '删除' : teaching ? '撤回教学回响' : '允许教学回响';
      const status = error instanceof ApiError ? error.status : 0;
      if (status === 404) deleted.current.add(annotationId);
      const message = status === 409 ? `批注已在别处更新，本次${action}未生效。`
        : status === 404 ? `该批注已删除或不可见，本次${action}未生效。`
        : `未能确认本次${action}是否成功，请核对最新列表。`;
      setFailure({ id: annotationId, message, ...(status === 409 && !remove && { conflictRev: factRev }) });
    } finally {
      setWriting(false);
    }
  }

  if (blocked) return null;
  const items = !writing && Array.isArray(read) ? read : undefined;
  const target = items?.find(item => item.annotationId === failure?.id);
  if (read === 'empty' && !failure) return null;
  return (
    <div className="intake-annotations">
      {failure && <p ref={alert} tabIndex={-1} className="error-text" role="alert">
        {failure.message}
        {target?.kind === 'note' && (target.teaching ? '该条当前已允许教学回响。' : '该条当前未允许教学回响。')}
      </p>}
      {writing ? <p role="status">正在更新批注…</p> : !items ? (
        <div role="status">
          {read === 'checking' ? '正在核实批注与用途…' : read === 'hidden' ? '批注暂不可见。' : '暂时无法核实批注与用途。'}
          <button type="button" className="text-button" onClick={() => setRetry(n => n + 1)}>重新核实批注</button>
        </div>
      ) : items.length === 0 ? <p role="status">当前没有可见的批注或划重点。</p> : (
        <Disclosure className="intake-details" open={open} onOpenChange={setOpen} summary={`我的批注与划重点 · ${items.length} 条`}>
          {items.some(item => item.kind === 'note') && <p className="field-help">允许教学回响后，同伴讲解时可以参考这条批注。</p>}
          <ul className="intake-annotation-list">
            {items.map(item => (
              <li key={item.annotationId}>
                <button type="button" className="intake-annotation-jump" onClick={async () => {
                  if (!ready.current || !isCurrent()) return;
                  const found = await jump(item);
                  if (ready.current) setLocated({ item, found });
                }}>
                  <span className="intake-annotation-kind">{item.kind === 'note' ? '批注' : '划重点'}</span>
                  <span className="intake-annotation-quote">{item.quote.length > 60 ? `${item.quote.slice(0, 60)}…` : item.quote}</span>
                </button>
                {located?.item === item && <div role="status">
                  {located.found ? '已定位到正文中的原句。' : '当前正文中无法唯一定位，已保留批注。'}
                  {item.rev && item.rev !== revision && <details open={!located.found}>
                    <summary>查看更正前第 {item.rev} 版原句</summary><blockquote>{item.quote}</blockquote>
                  </details>}
                </div>}
                {item.note && <p className="intake-annotation-note">{item.note}</p>}
                {item.kind === 'note' && (
                  <button type="button" className="text-button" onClick={() => void change(item, 'teaching')}>
                    {item.teaching ? '取消教学回响' : '允许教学回响'}
                  </button>
                )}
                <button type="button" className="text-button intake-annotation-delete" onClick={() => void change(item, 'delete')}>删除</button>
              </li>
            ))}
          </ul>
        </Disclosure>
      )}
    </div>
  );
}
