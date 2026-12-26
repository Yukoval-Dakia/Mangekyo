import { useState } from 'react';
import MathText from '../math-text';
import type { FocusedQuestion } from './types';

type Diagram = NonNullable<FocusedQuestion['diagramOverlay']>;
const coordinate = (n: number) => Number.isFinite(n) && n >= 0 && n <= 1;

export function readableDiagram(d: Diagram | undefined) {
  return d === undefined || Boolean(d && typeof d.slotId === 'string' && d.slotId &&
    Array.isArray(d.lines) && Array.isArray(d.labels) && (d.lines.length || d.labels.length) &&
    d.lines.every(line => Array.isArray(line) && line.length === 4 && line.every(coordinate)) &&
    d.labels.every(l => l && coordinate(l.x) && coordinate(l.y) && typeof l.text === 'string' && l.text.trim()));
}

export function QuestionDiagram({ diagram }: { diagram: Diagram | undefined }) {
  const [zoom, setZoom] = useState(false);
  if (diagram === undefined) return null;
  if (!diagram || !readableDiagram(diagram)) {
    return <p role="alert">题图不完整，请先<a href={location.href}>重新读取原题</a>。</p>;
  }
  const { lines, labels } = diagram;
  return (
    <figure data-slot-id={diagram.slotId} style={{ margin: '12px 0', minWidth: 0 }}>
      <button type="button" className="text-button" aria-pressed={zoom} onClick={() => setZoom(!zoom)}>
        {zoom ? '还原题图' : '放大题图'}
      </button>
      <div style={{ overflow: 'auto', padding: '1em 0' }} tabIndex={0} role="group" aria-label="原题底图">
        <div style={{ position: 'relative', width: zoom ? '200%' : '100%', aspectRatio: '2 / 1' }}>
          <svg width="100%" height="100%" viewBox="0 0 1000 1000" preserveAspectRatio="none" role="img"
            aria-label={`题图，${lines.length} 条线段，标注 ${labels.map(l => l.text).join('、')}`}>
            {lines.map(([x, y, u, v], i) => <line key={i} x1={x * 1000} y1={y * 1000} x2={u * 1000} y2={v * 1000}
              stroke="currentColor" strokeWidth={2} vectorEffect="non-scaling-stroke" />)}
          </svg>
          {labels.map(({ x, y, text }, i) => (
            <div key={i} style={{
              position: 'absolute', top: y * 100 + '%', left: x * 100 + '%', maxWidth: '60%',
              transform: `translate(${-100 * x}%, ${-100 * y}%)`, overflowWrap: 'anywhere',
              background: 'var(--md-sys-color-surface)', fontSize: zoom ? '1.5em' : '1em',
            }}><MathText text={text} /></div>
          ))}
        </div>
      </div>
      {labels.length > 0 && <figcaption style={{ overflowWrap: 'anywhere' }}>
        图中标注 <MathText text={labels.map(l => l.text).join('、')} />
      </figcaption>}
    </figure>
  );
}
