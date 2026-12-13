import { useEffect, useRef, useState } from 'react';
import { MotifBoundary, useMotifBreakdown } from '../knowledge-graph/MotifBreakdown';

export function MotifFooter({ pageId }: { pageId: string }) {
  const footer = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const state = useMotifBreakdown(visible, pageId);
  useEffect(() => {
    const element = footer.current;
    if (!element) return;
    if (typeof IntersectionObserver === 'undefined') {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) {
        observer.disconnect();
        setVisible(true);
      }
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return <div ref={footer}><MotifBoundary state={state} /></div>;
}
