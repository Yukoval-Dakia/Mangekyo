import { createContext, useCallback, useContext, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { InlineNode } from '@mangekyo/contracts/presentation';
import { parseInline } from '@mangekyo/presentation-runtime/mkx';

type RenderText = (text: string) => ReactNode;

interface Entry {
  id: string;
  anchor: HTMLElement;
  text: string;
  renderText: RenderText;
}
interface Notes {
  wide: boolean;
  entries: readonly Entry[];
  register: (entry: Entry) => () => void;
}
const Rail = createContext<Notes | null>(null);

// Only mounted notes participate. Unrevealed answers never enter the rail. One numbering sequence spans table cells.
export function AuthorNotes({ children }: { children: ReactNode }) {
  const [mounted, setEntries] = useState<Entry[]>([]);
  const entries = useMemo(() => mounted.toSorted((a, b) => a.anchor.compareDocumentPosition(b.anchor) &
    Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1), [mounted]);
  const [wide, setWide] = useState(false);
  const register = useCallback((entry: Entry) => {
    setEntries(list => [...list, entry]);
    return () => setEntries(list => list.filter(item => item !== entry));
  }, []);
  useLayoutEffect(() => {
    const media = window.matchMedia('(min-width: 1180px)');
    const sync = () => setWide(media.matches);
    sync();
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, []);
  return <div className="tb-annotated">
    <Rail.Provider value={{ wide, entries, register }}>{children}</Rail.Provider>
    {wide && entries.length > 0 && <aside className="tb-author-notes" aria-label="作者边注">
      {entries.map(({ id, text, renderText }, i) => <div key={id} role="note" id={id}><b>作者边注 {i + 1}</b> {renderText(text)}</div>)}
    </aside>}
  </div>;
}

export function InlineNotesOnly({ children }: { children: ReactNode }) {
  return <Rail.Provider value={null}>{children}</Rail.Provider>;
}

function Note({ node, renderText }: { node: Extract<InlineNode, { kind: 'note' }>; renderText: RenderText }) {
  const rail = useContext(Rail);
  const register = rail?.register;
  const anchor = useRef<HTMLSpanElement>(null);
  const id = useId();
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    if (!anchor.current || !register) return;
    return register({ id, anchor: anchor.current, text: node.text, renderText });
  }, [register, id, node.text, renderText]);
  const number = rail ? rail.entries.findIndex(entry => entry.id === id) + 1 : node.number;
  return <span ref={anchor}>
    {rail?.wide ? <sup className="mk-note-ref" aria-describedby={id}>注{number}</sup> : <>
      <button className="mk-note-toggle" type="button" aria-controls={id} aria-expanded={open}
        aria-label={'作者边注 ' + number} onClick={() => setOpen(!open)}>注{number}</button>
      <span role="note" className="mk-note" id={id} data-open={open}>（{renderText(node.text)}）</span>
    </>}
  </span>;
}

export function Inline({ node, renderText }: { node: InlineNode; renderText: RenderText }) {
  switch (node.kind) {
    case 'mark': return <mark className="mk-hl" data-hl-kind={node.highlight}>{renderText(node.text)}</mark>;
    case 'ink': return <span className="mk-ink" data-ink-tone={node.tone}>{renderText(node.text)}</span>;
    case 'strong': return <strong>{renderText(node.text)}</strong>;
    case 'note': return <Note node={node} renderText={renderText} />;
    case 'literal': return node.text;
    case 'text': return renderText(node.text);
  }
}

// Let Markdown handle the surrounding sentence, never the label or its attributes.
export function inlineMarkdown(source: string, streaming: boolean, id: string) {
  const nodes = parseInline(source, { streaming });
  const prefix = '#mk-inline-' + id + '-';
  const markdown = nodes.map((node, i) => {
    if (node.kind !== 'text') return '[·](' + prefix + i + ')';
    // A preceding exclamation mark must not turn the internal reference into a Markdown image.
    return nodes[i + 1] ? node.text.replace(/(?<!\\)!$/, '\\!') : node.text;
  }).join('');
  return { markdown, prefix, nodes };
}
