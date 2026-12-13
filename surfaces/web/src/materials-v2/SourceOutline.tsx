import { useEffect, useRef } from 'react';
import { useReadingResume } from '../reading-position';
import { openDeskLens } from '../shell/desk-lens-events';
import { Disclosure } from '../ui';
import { useResource } from '../workspace';

type Reading = {
  id: string; title: string; text: string; learningUse: boolean;
  sourceRef: { fact: { rev: number }; textFact?: { rev: number } };
  interrogation: {
    paragraphs: { start: number; end: number }[];
    skimRoute: { heading: string; start: number; label: string }[];
  } | null;
};

function ask(source: Reading, start: number, quote: string) {
  const { fact, textFact } = source.sourceRef;
  openDeskLens('companion', {
    title: source.title,
    sourceAsk: { id: source.id, start, quote, materialRev: fact.rev, ...(textFact && { intakeRev: textFact.rev }) },
  });
}

export function SourceOutline({ id }: { id: string }) {
  const reading = useReadingResume();
  const { data } = useResource<Reading>(`/materials/${encodeURIComponent(id)}/reading`);
  const source = data?.id === id && data.learningUse ? data : null;
  const outline = source?.interrogation;
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const article = root.current?.closest('article');
    if (!source || !outline || !article) return;
    let timer: ReturnType<typeof setTimeout>;
    const selected = () => {
      clearTimeout(timer);
      const selection = document.getSelection();
      if (!selection?.rangeCount || selection.isCollapsed) return;
      const range = selection.getRangeAt(0);
      const node = range.startContainer;
      const block = (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>('[data-reading-start]');
      if (!block || !article.contains(block) || !block.contains(range.endContainer)) return;
      const quote = selection.toString().trim();
      if (!quote) return;
      const offset = Number(block.dataset.readingStart);
      const prefix = range.cloneRange();
      prefix.selectNodeContents(block);
      prefix.setEnd(range.startContainer, range.startOffset);
      const exact = offset + prefix.toString().length + selection.toString().indexOf(quote);
      const start = source.text.startsWith(quote, exact) ? exact : source.text.indexOf(quote, offset);
      const end = block.nextElementSibling?.getAttribute('data-reading-start');
      if (start < offset || (end && start >= Number(end))) return;
      if (!outline.paragraphs.some(row => row.start <= start && row.end >= start + quote.length)) return;
      timer = setTimeout(() => ask(source, start, quote), 220);
    };
    document.addEventListener('selectionchange', selected);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('selectionchange', selected);
    };
  }, [source, outline]);

  if (!source || !outline?.skimRoute.length) return null;
  const ends = new Map(outline.paragraphs.map(row => [row.start, row.end]));
  return <div ref={root} className="source-outline">
    <Disclosure summary="目录骨架" defaultOpen={false} variant="inline">
      {outline.skimRoute.map(({ heading, start, label }) => (
        <div key={start} className="source-section">
          <button type="button" className="text-button" onClick={() => reading?.locate(start)}>
            <small>{label}</small>{heading}
          </button>
          <button type="button" className="text-button" onClick={() => ask(source, start, source.text.slice(start, ends.get(start)))}>
            追问这段
          </button>
        </div>
      ))}
    </Disclosure>
  </div>;
}
