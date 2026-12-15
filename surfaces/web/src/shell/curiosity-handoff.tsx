import { lazy, Suspense, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { Settings } from '../api';
import { ErrorBoundary } from '../ui/ErrorBoundary';
import type { ChatLink, Resource } from '../workspace';

const Companion = lazy(() => import('../companion').then(m => ({ default: m.Companion })));

export type Exploration = { quote: string; supplement: string };
export type OpenExploration = (draft: Exploration, signal: AbortSignal, failed: () => void) => void;

function Failed({ reject }: { reject: () => void }) {
  useLayoutEffect(reject, [reject]);
  return null;
}

// Mount the actual destination before changing history. Only the receiving navigation owns it.
export function useCuriosityHandoff(route: string, navSeq: number, navigate: (href: string) => void,
  settings: Settings | undefined, chats: Resource<ChatLink[]>) {
  const serial = useRef(0);
  const [page, setPage] = useState<{ id: number; nav: number; draft: Exploration }>();
  const [pending, setPending] = useState<{
    id: number; nav: number; draft: Exploration; signal: AbortSignal; reject: () => void;
  }>();
  const current = page?.nav === navSeq && route === '/companion' ? page : undefined;
  useLayoutEffect(() => {
    if (page && !current) setPage(undefined);
    if (pending && pending.nav !== navSeq) pending.reject();
  }, [page, current, pending, navSeq]);

  const open: OpenExploration = (draft, signal, failed) => {
    const id = ++serial.current;
    const cancel = () => setPending(prev => prev?.id === id ? undefined : prev);
    signal.addEventListener('abort', cancel, { once: true });
    setPending({ id, nav: navSeq, draft, signal, reject: () => {
      cancel();
      if (!signal.aborted) failed();
    } });
  };
  function accept() {
    if (!pending || pending.signal.aborted || pending.nav !== navSeq || pending.id !== serial.current) return;
    serial.current++;
    try {
      navigate('/companion');
    } catch {
      pending.reject();
      return;
    }
    setPage({ id: pending.id, nav: navSeq + 1, draft: pending.draft });
    setPending(undefined);
  }
  const render = (children: ReactNode) => <>
    {!current && <div key={route.split(/[?#]/)[0]} className="page-stage">{children}</div>}
    {[current, pending].map(item => item && (
      <div className="page-stage" key={item.id} hidden={item === pending}>
        <ErrorBoundary scope="page" fallback={item === pending ? <Failed reject={pending.reject} /> : undefined}>
          <Suspense fallback={null}>
            <Companion search="" settings={settings} chats={chats} onNavigate={navigate}
              exploration={item.draft} onReceived={item === pending ? accept : undefined} />
          </Suspense>
        </ErrorBoundary>
      </div>
    ))}
  </>;
  return { open, render };
}
